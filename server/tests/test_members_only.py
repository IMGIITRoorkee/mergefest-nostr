import json
from contextlib import closing

import pytest

from chaupal.events import sign_event
from chaupal.store import Store

URL = "wss://campus.example"
MARK = ["members-only", "1"]


def auth(ws, key, challenge, url=URL, accepted=True):
    proof = sign_event(key, 22242, "", [["challenge", challenge], ["relay", url]])
    ws.send_json(["AUTH", proof])
    assert ws.receive_json()[:3] == ["OK", proof["id"], accepted]


def test_auth_disabled_without_public_url(client, member_key):
    with client.websocket_connect("/") as ws:
        auth(ws, member_key, "anything", accepted=False)


def test_auth_and_saved_results(client, settings, member_key, store, new_key):
    settings.public_url = URL
    post = sign_event(member_key, 1, "campus", [MARK, ["-"]])
    store.add_event(post)
    with client.websocket_connect("/") as ws:
        kind, challenge = ws.receive_json()
        assert kind == "AUTH"
        auth(ws, member_key, "wrong", accepted=False)
        auth(ws, member_key, challenge, "wss://other.example", False)
        auth(ws, new_key(), challenge, accepted=False)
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


def test_late_parent_and_nested_reposts(store, member_key):
    parent = sign_event(member_key, 1, "campus", [MARK, ["t", "campus"]])
    reply = sign_event(member_key, 1, "reply", [["q", parent["id"]]])
    reaction = sign_event(member_key, 7, "+", [["e", reply["id"]]])
    repost = sign_event(member_key, 6, json.dumps(parent))
    nested = sign_event(member_key, 16, json.dumps(repost))
    bookmark = sign_event(member_key, 10003, "", [["e", parent["id"]]])
    for event in [reaction, reply, nested, bookmark]:
        store.add_event(event)
    assert store.count([{}]) == 3
    before = store.visibility_version()
    store.add_event(parent)
    assert before != store.visibility_version()
    assert store.query([{}], 10) == [bookmark]
    assert store.count([{}], member=True) == 5
    assert store.trending_tags() == []
    assert store.negentropy_items({}, 10) == [
        (bookmark["created_at"], bytes.fromhex(bookmark["id"]))
    ]
    store.set_hidden(parent["id"], True)
    snapshot = store.backup_snapshot()
    assert snapshot["private"] == []
    assert snapshot["hidden"] == []
