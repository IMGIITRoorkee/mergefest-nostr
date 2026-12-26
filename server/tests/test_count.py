import random

import pytest

from chaupal import store as storage
from chaupal.events import sign_event
from chaupal.filters import matches_any


def note(i, tags, kind=7):
    return {
        "id": f"{i:064x}",
        "pubkey": f"{i % 5:064x}",
        "created_at": i,
        "kind": kind,
        "tags": tags,
    }


def test_count_is_sql_only_and_not_capped(client, store, settings, monkeypatch):
    total = settings.max_limit + 7
    for i in range(total):
        store.add_event(note(i, [["e", "post"], ["e", "post"]]))
    f = {"kinds": [7], "#e": ["post"]}
    assert len(store.query([f], settings.max_limit)) == settings.max_limit
    with monkeypatch.context() as patch:
        patch.setattr(storage.json, "loads", lambda *_: pytest.fail("decoded a stored event"))
        assert store.count([f, {"#e": ["post"]}]) == total
    assert (
        45 in client.get("/", headers={"Accept": "application/nostr+json"}).json()["supported_nips"]
    )
    with client.websocket_connect("/") as ws:
        ws.send_json(["COUNT", "q", f])
        assert ws.receive_json() == ["COUNT", "q", {"count": total}]


def test_count_uses_tag_index_and_deduplicates_before_limit(store, monkeypatch):
    older = note(1, [["t", "quiz"]])
    newest = note(2, [["t", "quiz"], ["t", "club"]])
    for event in (older, newest):
        store.add_event(event)
    filters = [{"#t": ["quiz", "club"], "since": 1, "limit": 2}, {"ids": [newest["id"]]}]
    plan = []
    run_count = store._run_count

    def inspect_query(db, sql, params, deadline):
        plan.extend(row[3] for row in db.execute("EXPLAIN QUERY PLAN " + sql, params))
        return run_count(db, sql, params, deadline)

    monkeypatch.setattr(store, "_run_count", inspect_query)
    assert store.count(filters) == len(store.query(filters, 10)) == 2
    assert any("tags_lookup" in step for step in plan), plan
    assert not any("SCAN events" in step for step in plan), plan


def test_count_req_and_negentropy_share_tag_filters_but_keep_their_own_caps(store):
    for i in range(1, 5):
        store.add_event(note(i, [["t", "quiz"], ["t", "club"]], 1))
    store.set_hidden(note(4, [])["id"], True)
    tags = {"#t": ["quiz", "club"], "since": 1}
    assert len(store.query([tags], 1)) == 1
    assert store.count([tags]) == len(store.negentropy_items(tags, 3)) == 3
    with pytest.raises(ValueError, match="too many events"):
        store.negentropy_items(tags, 2)

    for extra in ({}, {"authors": [note(2, [])["pubkey"]]}, {"#t": []}):
        limited = {**tags, "limit": 2, **extra}
        expected = store.query([limited], 10)
        assert store.count([limited]) == len(expected)
        assert store.negentropy_items(limited, 2) == [
            (event["created_at"], bytes.fromhex(event["id"])) for event in expected
        ]


def test_count_matches_req_for_overlapping_filters(store):
    rng = random.Random(45)
    values = ["quiz", "x", "y", "a'b", ""]
    letters = ["t", "e", "E", "p"]
    events = []
    for i in range(200):
        tags = [
            [rng.choice(letters), rng.choice(values), "ignored"] for _ in range(rng.randrange(6))
        ]
        event = note(i, tags, rng.choice([1, 7]))
        store.add_event(event)
        events.append(event)

    def random_filter():
        options = {
            "authors": [rng.choice(events)["pubkey"]],
            "ids": [rng.choice(events)["id"]],
            "since": rng.randrange(200),
            "until": rng.randrange(200),
            "kinds": rng.sample([1, 7], rng.randrange(3)),
            **{"#" + key: rng.sample(values, rng.randrange(4)) for key in letters},
        }
        return {k: options[k] for k in rng.sample(list(options), rng.randrange(1, 5))}

    for _ in range(500):
        filters = [random_filter() for _ in range(rng.randint(1, 4))]
        filters.append(filters[0])
        expected = sum(matches_any(filters, e) for e in events)
        assert store.count(filters) == len(store.query(filters, len(events))) == expected, filters

    for key in ("ids", "kinds", "authors", "#e"):
        assert store.count([{key: []}]) == 0
    assert store.count([{}, {"#t": ["quiz"]}, {"kinds": [1]}, {}]) == len(events)


def test_count_respects_visibility_and_explicit_limits_before_union(store):
    for i in range(6):
        store.add_event(note(i, [["t", "quiz"]], 1))
    store.set_hidden(note(5, [])["id"], True)
    store.add_event(note(6, [["t", "quiz"]], 1984))
    assert store.count([{}]) == 5
    filters = [{"limit": 2}, {"#t": ["quiz"], "until": 3, "limit": 2}, {"limit": 0}]
    assert store.count(filters) == len(store.query(filters, 100)) == 3


@pytest.mark.parametrize("kind", [0, 31923])
def test_count_and_req_keep_hidden_slots_out_after_edits(store, kind):
    tags = [["t", "quiz"]]
    if kind == 31923:
        tags.append(["d", "quiz-1"])
    original = note(1, tags, kind)
    store.add_event(original)
    assert store.set_hidden(original["id"], True)

    # A new ID for the same author's profile or calendar slot stays hidden.
    edited = note(6, tags, kind)
    assert edited["pubkey"] == original["pubkey"]
    store.add_event(edited)
    filters = [{"kinds": [kind]}, {"#t": ["quiz"]}]
    assert store.count(filters) == len(store.query(filters, 10)) == 0

    assert store.set_hidden(edited["id"], False)
    assert store.count(filters) == len(store.query(filters, 10)) == 1


def test_count_and_req_share_id_but_not_subscription(client, member_key):
    with client.websocket_connect("/") as ws:
        ws.send_json(["REQ", "q", {"kinds": [1]}])
        assert ws.receive_json() == ["EOSE", "q"]
        ws.send_json(["COUNT", "q", {"kinds": [7]}])
        assert ws.receive_json() == ["COUNT", "q", {"count": 0}]
        ws.send_json(["COUNT", "q", {"kinds": "bad"}])
        assert ws.receive_json()[:2] == ["CLOSED", "q"]
        event = sign_event(member_key, 1, "hello")
        ws.send_json(["EVENT", event])
        assert ws.receive_json()[:3] == ["OK", event["id"], True]
        assert ws.receive_json() == ["EVENT", "q", event]
        ws.send_json(["CLOSE", "q"])
        ws.send_json(["COUNT", "q", {}])
        assert ws.receive_json() == ["COUNT", "q", {"count": 1}]


def test_invalid_count_does_not_close_socket(client):
    with client.websocket_connect("/") as ws:
        for args in (
            [],
            ["q"],
            ["", {}],
            [[], {}],
            ["x" * 65, {}],
            ["q", {}, None],
            ["q", {"#t": "bad"}],
            ["q", {"since": 10**100}],
        ):
            ws.send_json(["COUNT", *args])
            kind, _, reason = ws.receive_json()
            assert kind == "CLOSED" and reason
        ws.send_json(["COUNT", "valid", {}])
        assert ws.receive_json() == ["COUNT", "valid", {"count": 0}]


def test_timeout_clears_progress_handler_and_keeps_socket(client, store, monkeypatch):
    for i in range(500):
        store.add_event(note(i, [["t", "quiz"]]))
    busy = store.db.execute("PRAGMA busy_timeout").fetchone()[0]
    with client.websocket_connect("/") as ws:
        with monkeypatch.context() as patch:
            patch.setattr(storage, "COUNT_TIMEOUT_SECONDS", 0)
            ws.send_json(["COUNT", "q", {"#t": ["quiz"]}])
            assert ws.receive_json() == ["CLOSED", "q", "error: count timed out"]
        assert store.db.execute("PRAGMA busy_timeout").fetchone()[0] == busy
        assert len(store.query([{}], 500)) == 500
        ws.send_json(["COUNT", "q", {}])
        assert ws.receive_json() == ["COUNT", "q", {"count": 500}]


def test_count_burst_is_limited_per_connection(client, monkeypatch):
    from chaupal import relay

    # Hold the window open even on slow CI machines.
    monkeypatch.setattr(relay, "COUNT_WINDOW_SECONDS", 60)
    with client.websocket_connect("/") as ws, client.websocket_connect("/") as other:
        for i in range(100):
            ws.send_json(["COUNT", str(i), {}])
        for i in range(100):
            reply = ws.receive_json()
            if i < relay.COUNT_BURST:
                assert reply == ["COUNT", str(i), {"count": 0}]
            else:
                assert reply[:2] == ["CLOSED", str(i)]
                assert reply[2].startswith("rate-limited:")
        other.send_json(["COUNT", "q", {}])
        assert other.receive_json() == ["COUNT", "q", {"count": 0}]
        ws.send_json(["REQ", "q", {}])
        assert ws.receive_json() == ["EOSE", "q"]
        monkeypatch.setattr(relay, "COUNT_WINDOW_SECONDS", 0)
        ws.send_json(["COUNT", "q", {}])
        assert ws.receive_json() == ["COUNT", "q", {"count": 0}]


def test_slow_count_does_not_block_another_connection(client, store, monkeypatch):
    from threading import Event

    started, resume = Event(), Event()
    original = store.count

    def slow_count(filters):
        started.set()
        assert resume.wait(5)
        return original(filters)

    monkeypatch.setattr(store, "count", slow_count)
    with client.websocket_connect("/") as slow, client.websocket_connect("/") as other:
        slow.send_json(["COUNT", "slow", {}])
        try:
            assert started.wait(5)
            other.send_json(["REQ", "fast", {}])
            assert other.receive_json() == ["EOSE", "fast"]
        finally:
            resume.set()
        assert slow.receive_json() == ["COUNT", "slow", {"count": 0}]


def test_count_budget_survives_reconnects(client, store, monkeypatch):
    from chaupal import relay

    monkeypatch.setattr(relay, "COUNT_WINDOW_SECONDS", 60)
    calls = []

    def counted(filters):
        calls.append(filters)
        return 0

    monkeypatch.setattr(store, "count", counted)
    for i in range(20):
        with client.websocket_connect("/") as ws:
            for j in range(4):
                ws.send_json(["COUNT", "q", {}])
                reply = ws.receive_json()
                if 4 * i + j < relay.COUNT_PROCESS_BURST:
                    assert reply == ["COUNT", "q", {"count": 0}]
                else:
                    assert reply[:2] == ["CLOSED", "q"]
                    assert reply[2].startswith("rate-limited:")
            ws.send_json(["REQ", "q", {}])
            assert ws.receive_json() == ["EOSE", "q"]
    assert len(calls) == relay.COUNT_PROCESS_BURST
    monkeypatch.setattr(relay, "COUNT_WINDOW_SECONDS", 0)
    with client.websocket_connect("/") as ws:
        ws.send_json(["COUNT", "q", {}])
        assert ws.receive_json() == ["COUNT", "q", {"count": 0}]


def test_disconnect_does_not_free_a_running_count(client, store, monkeypatch):
    from threading import Event

    from chaupal import relay

    monkeypatch.setattr(relay, "COUNT_CONCURRENCY", 1)
    started, resume = Event(), Event()

    def slow(filters):
        started.set()
        assert resume.wait(5)
        return 0

    monkeypatch.setattr(store, "count", slow)
    try:
        with client.websocket_connect("/") as first:
            first.send_json(["COUNT", "slow", {}])
            assert started.wait(5)
        with client.websocket_connect("/") as other:
            other.send_json(["COUNT", "second", {}])
            reply = other.receive_json()
            assert reply[:2] == ["CLOSED", "second"]
            assert reply[2].startswith("rate-limited:")
            other.send_json(["REQ", "ok", {}])
            assert other.receive_json() == ["EOSE", "ok"]
    finally:
        resume.set()


def test_count_and_req_skip_expired_matches_before_limit(store):
    now = 50
    store.now = lambda: now
    valid = note(1, [["t", "quiz"]])
    expiring = note(2, [["t", "quiz"], ["expiration", "51"], ["expiration", "100"]])
    for event in (valid, expiring):
        store.add_event(event)
    # Before expiry, the limited filter and the ID filter match different events.
    filters = [{"#t": ["quiz"], "limit": 1}, {"ids": [valid["id"]]}]
    assert store.count(filters) == len(store.query(filters, 10)) == 2
    now = 51
    assert store.query(filters[:1], 10) == [valid]
    assert store.count(filters) == len(store.query(filters, 10)) == 1
    assert store.count([{"ids": [expiring["id"]]}]) == 0


def test_count_accepts_huge_expiration_and_ignores_malformed_legacy_tag(store):
    for i, value in enumerate(["99999999999999999999", "invalid", "-1"]):
        store.add_event(note(i, [["expiration", value]]))
    assert store.count([{}]) == len(store.query([{}], 10)) == 2
