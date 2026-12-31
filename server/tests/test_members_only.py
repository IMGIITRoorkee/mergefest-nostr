import json
from contextlib import closing

import pytest

from chaupal.events import sign_event
from chaupal.store import AccessError, Store

URL = "wss://campus.example"
MARK = ["members-only", "1"]


def auth(ws, key, challenge, url=URL, accepted=True):
    proof = sign_event(key, 22242, "", [["challenge", challenge], ["relay", url]])
    ws.send_json(["AUTH", proof])
    assert ws.receive_json()[:3] == ["OK", proof["id"], accepted]


def test_auth_and_saved_results(client, settings, member_key, store):
    settings.public_url = URL
    post = sign_event(member_key, 1, "campus", [MARK, ["-"]])
    store.add_event(post)
    with client.websocket_connect("/") as ws:
        kind, challenge = ws.receive_json()
        assert kind == "AUTH"
        ws.send_json(["REQ", "feed", {}])
        assert ws.receive_json() == ["EOSE", "feed"]
        ws.send_json(["COUNT", "n", {}])
        assert ws.receive_json() == ["COUNT", "n", {"count": 0}]
        ws.send_json(["EVENT", post])
        assert ws.receive_json()[2] is False
        auth(ws, member_key, challenge, URL + "/")
        ws.send_json(["REQ", "feed", {}])
        assert ws.receive_json() == ["EVENT", "feed", post]
        assert ws.receive_json() == ["EOSE", "feed"]
        ws.send_json(["COUNT", "n", {}])
        assert ws.receive_json() == ["COUNT", "n", {"count": 1}]


@pytest.mark.parametrize("revoke", ["ban_member", "remove_member"])
def test_other_worker_revokes_live_access(client, settings, member_key, new_key, revoke):
    settings.public_url = URL
    author = new_key()
    with (
        closing(Store(settings.db_path)) as other,
        client.websocket_connect("/") as ws,
        client.websocket_connect("/") as visitor,
    ):
        auth(ws, member_key, ws.receive_json()[1])
        assert visitor.receive_json()[0] == "AUTH"
        for socket in (ws, visitor):
            socket.send_json(["REQ", "feed", {}])
            assert socket.receive_json() == ["EOSE", "feed"]
        first = sign_event(author, 1, "members", [MARK])
        other.add_event(first)
        assert ws.receive_json() == ["EVENT", "feed", first]
        getattr(other, revoke)("meera")
        other.add_event(sign_event(author, 1, "after", [MARK]))
        public = sign_event(author, 1, "public")
        other.add_event(public)
        for socket in (ws, visitor):
            assert socket.receive_json() == ["EVENT", "feed", public]


def test_late_parent_keeps_reply_public(store, member_key):
    parent = sign_event(member_key, 1, "campus", [MARK, ["t", "campus"]])
    reply = sign_event(member_key, 1, "reply", [["q", parent["id"]]])
    store.add_event(reply)
    store.add_event(parent)
    assert store.query([{}], 10) == [reply]
    assert store.trending_tags() == []
    for kind in (1, 6, 16, 7, 1018):
        with pytest.raises(AccessError, match="publicly reference"):
            store.add_event(sign_event(member_key, kind, "", [["e", parent["id"]]]))
    with pytest.raises(AccessError):
        store.add_event(sign_event(member_key, 6, json.dumps(parent)))
    assert store.add_event(sign_event(member_key, 1, "ok", [MARK, ["e", parent["id"]]]))
    store.set_hidden(parent["id"], True)
    snapshot = store.backup_snapshot()
    assert snapshot["private"] == []
    assert snapshot["hidden"] == [parent["id"]]


@pytest.mark.parametrize(
    "kind,tag",
    [
        (1, ["members-only"]),
        (1, ["members-only", "true"]),
        (1, [*MARK, ""]),
        (30023, MARK),
        (1068, MARK),
    ],
)
def test_invalid_marker(client, member_key, kind, tag):
    with client.websocket_connect("/") as ws:
        ws.send_json(["EVENT", sign_event(member_key, kind, "test", [tag])])
        _, _, ok, message = ws.receive_json()
        assert not ok and "members-only" in message


def test_migrate_existing_posts(tmp_path, member_key):
    path = str(tmp_path / "old.db")
    public = sign_event(member_key, 1, "public")
    protected = sign_event(member_key, 1, "campus", [MARK])
    with closing(Store(path)) as db:
        db.add_event(public)
        db.add_event(protected)
        db.db.execute("ALTER TABLE events DROP COLUMN members_only")
    with closing(Store(path)) as db:
        assert db.query([{}], 10) == [public]
        assert db.count([{}], member=True) == 2
