import asyncio
import json
import sqlite3
from contextlib import closing

import pytest
from test_relay_queue import FakeSocket, connected, until

from chaupal import migrations
from chaupal.events import public_key, sign_event
from chaupal.relay import COUNT_CONCURRENCY, Relay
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
    legacy = sign_event(member_key, 1, "legacy", [["members-only", "legacy"]])
    with closing(sqlite3.connect(path)) as raw:
        for number, apply in enumerate(migrations.MIGRATIONS[:5], start=1):
            apply(raw)
            raw.execute(f"PRAGMA user_version = {number}")
        for event in (public, protected, legacy):
            raw.execute(
                "INSERT INTO events"
                " (id, pubkey, created_at, kind, raw, replacement_key, expires_at)"
                " VALUES (?, ?, ?, ?, ?, NULL, NULL)",
                (
                    event["id"],
                    event["pubkey"],
                    event["created_at"],
                    event["kind"],
                    json.dumps(event),
                ),
            )
        raw.commit()
    assert migrations.migrate(path) == 5
    with closing(Store(path)) as db:
        assert migrations.version(db.db) == migrations.VERSION
        assert db.query([{}], 10) == [public]
        assert db.count([{}], member=True) == 3


def test_repost_of_members_only_note_refused(store, member_key):
    # Repost arriving first (target note not stored yet)
    unstored = sign_event(member_key, 1, "secret unstored", [MARK])
    for kind in (6, 16):
        with pytest.raises(AccessError):
            store.add_event(sign_event(member_key, kind, json.dumps(unstored)))

    # Repost of a deleted members-only note
    deleted = sign_event(member_key, 1, "secret deleted", [MARK])
    assert store.add_event(deleted)
    deletion = sign_event(member_key, 5, "remove", [["e", deleted["id"]]])
    assert store.add_event(deletion)
    assert not store.has_event(deleted["id"])
    for kind in (6, 16):
        with pytest.raises(AccessError):
            store.add_event(sign_event(member_key, kind, json.dumps(deleted)))

    # Repost of a repost (nested), both unstored and after deletion
    for inner_kind in (6, 16):
        for outer_kind in (6, 16):
            inner_unstored = sign_event(member_key, inner_kind, json.dumps(unstored))
            with pytest.raises(AccessError):
                store.add_event(sign_event(member_key, outer_kind, json.dumps(inner_unstored)))
            inner_deleted = sign_event(member_key, inner_kind, json.dumps(deleted))
            with pytest.raises(AccessError):
                store.add_event(sign_event(member_key, outer_kind, json.dumps(inner_deleted)))

    # Embedded note with malformed members-only tag
    malformed = sign_event(member_key, 1, "bad tag", [["members-only", "true"]])
    with pytest.raises(AccessError):
        store.add_event(sign_event(member_key, 6, json.dumps(malformed)))


def test_kind_1111_and_uppercase_e_tag_refused(store, member_key):
    parent = sign_event(member_key, 1, "campus", [MARK])
    public = sign_event(member_key, 1, "public")
    store.add_event(parent)
    store.add_event(public)
    for tag in (["e", parent["id"]], ["E", parent["id"]], ["q", parent["id"]]):
        with pytest.raises(AccessError, match="publicly reference"):
            store.add_event(sign_event(member_key, 1111, "comment", [tag]))
    with pytest.raises(AccessError, match="publicly reference"):
        store.add_event(sign_event(member_key, 1, "reply", [["E", parent["id"]]]))
    assert store.add_event(sign_event(member_key, 1111, "ok", [["E", public["id"]]]))


def test_count_refresh_error_does_not_leak_slot(settings, store, member_key, monkeypatch):
    settings.public_url = URL
    relay = Relay(store, settings)
    store.add_event(sign_event(member_key, 1, "campus", [MARK]))

    async def run():
        reader = FakeSocket()
        async with connected(relay, reader):
            await until(lambda: reader.got)
            proof = sign_event(
                member_key,
                22242,
                "",
                [["challenge", reader.got[0][1]], ["relay", URL]],
            )
            reader.say("AUTH", proof)
            await until(lambda: len(reader.got) == 2)
            assert reader.got[1][:3] == ["OK", proof["id"], True]

            def fail_active(_pubkeys):
                raise sqlite3.OperationalError("db busy")

            with monkeypatch.context() as patch:
                patch.setattr(store, "active_members", fail_active)
                for i in range(COUNT_CONCURRENCY + 1):
                    reader.say("COUNT", f"c{i}", {})
                    await until(lambda n=i + 3: len(reader.got) == n)
                    assert reader.got[-1] == ["CLOSED", f"c{i}", "error: could not execute count"]
                    assert relay.active_counts == 0

            reader.say("COUNT", "ok", {})
            await until(lambda: len(reader.got) == COUNT_CONCURRENCY + 4)
            assert reader.got[-1] == ["COUNT", "ok", {"count": 1}]
            assert relay.active_counts == 0

    asyncio.run(run())


def test_no_membership_triggers_and_connected_keys_query(store, member_key, new_key):
    triggers = [
        row[0] for row in store.db.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    ]
    assert not any("membership" in name for name in triggers)
    assert not store.db.execute("SELECT 1 FROM relay_state WHERE key = 'membership'").fetchone()

    active_pk = public_key(member_key)
    banned_key = new_key()
    banned_pk = public_key(banned_key)
    store.add_member(banned_pk, "banned")
    store.ban_member("banned")
    unknown_pk = public_key(new_key())

    assert store.active_members([active_pk, banned_pk, unknown_pk]) == {active_pk}
    assert store.active_members([]) == set()
