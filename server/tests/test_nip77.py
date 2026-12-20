import pytest

from chaupal import nip77
from chaupal.events import sign_event
from chaupal.negentropy import Negentropy
from chaupal.store import REPORT_KIND

EMPTY = "6100000200"


def exchange(ws, *message):
    ws.send_json(message)
    return ws.receive_json()


def test_public_snapshot_filters_and_privacy(client, store, member_key):
    visible = sign_event(member_key, 1, "quiz", [["t", "quiz"]], 10)
    hidden = sign_event(member_key, 1, "hidden", [["t", "quiz"]], 20)
    other = sign_event(member_key, 1, "other", created_at=30)
    report = sign_event(member_key, REPORT_KIND, "", [["e", hidden["id"]]], 40)
    for event in (visible, hidden, other, report):
        store.add_event(event)
    store.set_hidden(hidden["id"], True)
    with client.websocket_connect("/") as ws:
        for filter_, expected in [
            ({}, [visible, other]),
            ({"#t": ["quiz"], "limit": 1}, [visible]),
            ({"authors": [visible["pubkey"]], "since": 20}, [other]),
            ({"ids": [hidden["id"], report["id"]]}, []),
            ({"kinds": [REPORT_KIND]}, []),
        ]:
            peer = Negentropy([])
            kind, sub, response = exchange(ws, "NEG-OPEN", "s", filter_, peer.initiate().hex())
            assert (kind, sub) == ("NEG-MSG", "s")
            assert peer.reconcile(bytes.fromhex(response)) == (
                None,
                set(),
                {bytes.fromhex(e["id"]) for e in expected},
            )


def test_snapshot_and_req_have_separate_lifetimes(client, store, member_key):
    with client.websocket_connect("/") as ws:
        assert exchange(ws, "REQ", "s", {}) == ["EOSE", "s"]
        assert exchange(ws, "NEG-OPEN", "s", {}, EMPTY) == ["NEG-MSG", "s", EMPTY]
        post = sign_event(member_key, 1, "new")
        assert exchange(ws, "EVENT", post)[0] == "OK"
        assert ws.receive_json() == ["EVENT", "s", post]
        ws.send_json(["CLOSE", "s"])
        assert exchange(ws, "NEG-MSG", "s", EMPTY)[2] == EMPTY
        assert post["id"] in exchange(ws, "NEG-OPEN", "s", {}, EMPTY)[2]
        ws.send_json(["NEG-CLOSE", "s"])
        assert exchange(ws, "NEG-MSG", "s", EMPTY)[0] == "NEG-ERR"


def test_moderation_invalidates_an_open_snapshot(client, store, member_key):
    post = sign_event(member_key, 1, "hidden during reconciliation")
    store.add_event(post)
    with client.websocket_connect("/") as ws:
        assert exchange(ws, "NEG-OPEN", "s", {}, "61")[0] == "NEG-MSG"
        assert store.set_hidden(post["id"], True)
        assert exchange(ws, "NEG-MSG", "s", EMPTY)[0] == "NEG-ERR"
        assert exchange(ws, "NEG-OPEN", "s", {}, EMPTY) == ["NEG-MSG", "s", EMPTY]
        assert store.set_hidden(post["id"], False)
        assert post["id"] in exchange(ws, "NEG-OPEN", "s", {}, EMPTY)[2]


def test_version_negotiation_does_not_scan(client, monkeypatch):
    monkeypatch.setattr(nip77.Sessions, "_snapshot", lambda *_: pytest.fail("unexpected scan"))
    with client.websocket_connect("/") as ws:
        assert exchange(ws, "NEG-OPEN", "s", {}, "62") == ["NEG-MSG", "s", "61"]


def test_scan_cap_is_separate_from_req_limit(client, store, member_key, settings, monkeypatch):
    settings.max_limit = 1
    monkeypatch.setattr(nip77, "MAX_SCAN", 2)
    for i in range(3):
        store.add_event(sign_event(member_key, 1, str(i), [["t", "quiz"]], created_at=i))
    with client.websocket_connect("/") as ws:
        for filter_ in ({}, {"#t": ["quiz"]}):
            assert exchange(ws, "NEG-OPEN", "s", filter_, EMPTY)[0] == "NEG-ERR"
        # An indexed lookup with no hits no longer scans the three unrelated posts.
        assert exchange(ws, "NEG-OPEN", "s", {"#t": ["missing"]}, EMPTY) == ["NEG-MSG", "s", EMPTY]
        result = exchange(ws, "NEG-OPEN", "s", {"since": 1}, EMPTY)
        assert result[0] == "NEG-MSG"
        assert result[2].startswith("6100000202")


def test_indexed_sync_matches_req_across_expiration_and_ties(store, member_key):
    tags = [["t", "quiz"], ["t", "event"]]
    newest = sign_event(member_key, 1, "expires", tags + [["expiration", "101"]], 20)
    for event in [
        newest,
        sign_event(member_key, 1, "a", tags, 10),
        sign_event(member_key, 1, "b", tags, 10),
    ]:
        store.add_event(event)
    for now in (100, 101):
        store.now = lambda now=now: now
        for extra in ({}, {"authors": [newest["pubkey"]]}):
            filter_ = {"#t": ["quiz", "event"], "limit": 2, **extra}
            expected = store.query([filter_], 10)
            assert len(expected) == 2
            assert (newest in expected) == (now == 100)
            assert store.negentropy_items(filter_, 2) == [
                (event["created_at"], bytes.fromhex(event["id"])) for event in expected
            ]


def test_error_closes_only_the_affected_session(client):
    with client.websocket_connect("/") as ws:
        assert exchange(ws, "NEG-OPEN", "a", {}, EMPTY)[0] == "NEG-MSG"
        assert exchange(ws, "NEG-OPEN", "b", {}, EMPTY)[0] == "NEG-ERR"
        assert exchange(ws, "NEG-MSG", "a", EMPTY)[0] == "NEG-MSG"
        assert exchange(ws, "NEG-MSG", "a", "zz")[0] == "NEG-ERR"
        assert exchange(ws, "NEG-MSG", "a", EMPTY)[0] == "NEG-ERR"
        for bad in (None, "61 00", "61ff", "aa" * (nip77.FRAME_SIZE + 1)):
            assert exchange(ws, "NEG-OPEN", "a", {}, bad)[0] == "NEG-ERR"
        assert exchange(ws, "NEG-OPEN", "a", {"kinds": "1"}, EMPTY)[0] == "NEG-ERR"
        assert exchange(ws, "REQ", "a", {}) == ["EOSE", "a"]


def test_opens_limited_across_connections(client, app, monkeypatch):
    monkeypatch.setattr(nip77, "OPENS_PER_MINUTE", 2)
    with client.websocket_connect("/") as ws:
        for _ in range(2):
            assert exchange(ws, "NEG-OPEN", "s", {}, EMPTY)[0] == "NEG-MSG"
    assert not app.state.relay.negentropy.active
    with client.websocket_connect("/") as ws:
        assert exchange(ws, "NEG-OPEN", "s", {}, EMPTY)[0] == "NEG-ERR"


@pytest.mark.parametrize("limit", ["MAX_PER_IP", "MAX_SESSIONS"])
def test_concurrent_sessions(client, monkeypatch, limit):
    monkeypatch.setattr(nip77, limit, 1)
    with client.websocket_connect("/") as first, client.websocket_connect("/") as second:
        assert exchange(first, "NEG-OPEN", "s", {}, EMPTY)[0] == "NEG-MSG"
        assert exchange(second, "NEG-OPEN", "s", {}, EMPTY)[0] == "NEG-ERR"


@pytest.mark.parametrize("name,value", [("MAX_ROUNDS", 1), ("IDLE_SECONDS", 0)])
def test_session_expiry(client, monkeypatch, name, value):
    monkeypatch.setattr(nip77, name, value)
    with client.websocket_connect("/") as ws:
        assert exchange(ws, "NEG-OPEN", "s", {}, EMPTY)[0] == "NEG-MSG"
        assert exchange(ws, "NEG-MSG", "s", EMPTY)[0] == "NEG-ERR"


def test_total_deadline_discards_an_expired_scan(client, app, monkeypatch):
    monkeypatch.setattr(nip77, "SESSION_SECONDS", 0)
    with client.websocket_connect("/") as ws:
        assert exchange(ws, "NEG-OPEN", "s", {}, EMPTY)[0] == "NEG-ERR"
        assert not app.state.relay.negentropy.active
