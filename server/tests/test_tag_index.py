import json
import random
import sqlite3

import pytest

from chaupal import migrations
from chaupal.filters import check_filter, matches
from chaupal.store import Store


def note(i, tags, kind=1):
    return {"id": f"{i:064x}", "pubkey": "a" * 64, "created_at": i, "kind": kind, "tags": tags}


def test_tag_semantics_and_limit(store):
    older = note(1, [["e", "x"], ["E", "Z"]])
    newer = note(2, [["e", "x", "ignored"], ["e", "x"], ["e", "y"], ["E", "Z"]])
    for event in (older, newer, note(3, [[], ["e"], ["emoji", "x"], ["é", "x"]])):
        store.add_event(event)
    assert store.db.execute("SELECT count(*) FROM event_tags").fetchone()[0] == 5
    assert check_filter({"#é": ["x"]})
    assert store.query([{"#e": ["x", "y"], "#E": ["Z"]}], 2) == [newer, older]
    assert store.query([{"#e": ["ignored"]}, {"#E": ["x"]}, {"#e": []}], 10) == []
    assert store.query([{"#e": ["x"], "limit": 0}], 10) == []
    assert store.query([{"#e": ["x"]}], 1) == [newer]
    store.set_hidden(newer["id"], True)
    assert store.query([{"#e": ["x"]}], 1) == [older]


def test_matches_random_filters(store):
    rng = random.Random(33)
    letters = ["t", "e", "E", "p"]
    values = ["quiz", "club", "", "a'b", "📢"]
    events = []
    for i in range(3000):
        tags = [[rng.choice(letters), rng.choice(values)] for _ in range(rng.randrange(6))]
        event = note(i, tags, rng.choice([1, 7]))
        event["pubkey"] = f"{rng.randrange(6):064x}"
        store.add_event(event)
        events.append(event)
    for _ in range(2000):
        f = {
            k: rng.sample(values, rng.randrange(4))
            for k in rng.sample(["#" + letter for letter in letters], rng.randint(1, 3))
        }
        if rng.random() < 0.5:
            f["since"] = rng.randrange(3000)
        if rng.random() < 0.5:
            f["kinds"] = [rng.choice([1, 7])]
        if rng.random() < 0.5:
            f["authors"] = [rng.choice(events)["pubkey"]]
        limit = rng.choice([0, 5, 3000])
        expected = [event for event in reversed(events) if matches(f, event)]
        assert store.query([f], limit) == expected[:limit], f


def test_replacement_rejection_removal_and_ephemeral_events(store):
    old = note(1, [["t", "old"]], 3)
    new = note(2, [["t", "new"]], 3)
    assert store.add_event(old)
    assert store.add_event(new)
    assert not store.add_event(old)
    assert not store.add_event(new)
    assert store.add_event(note(3, [["t", "old"]], 20000))
    assert not store.query([{"#t": ["old"]}], 10)
    assert store.query([{"#t": ["new"]}], 10) == [new]
    store.db.execute("DELETE FROM events WHERE id = ?", (new["id"],))
    assert not store.db.execute("SELECT * FROM event_tags").fetchall()


def test_backfill_rolls_back_then_retries(tmp_path, monkeypatch):
    path = str(tmp_path / "existing.db")
    events = [note(i, [["t", "quiz"]]) for i in range(4)]
    db = sqlite3.connect(path)
    db.execute(
        "CREATE TABLE events (id TEXT PRIMARY KEY, pubkey, created_at, kind, raw, replacement_key)"
    )
    db.execute("PRAGMA user_version = 1")
    for event in [*events, note(4, [["t", "quiz"]], 1984)]:
        db.execute(
            "INSERT INTO events VALUES (:id, :pubkey, :created_at, :kind, :raw, NULL)",
            {**event, "raw": json.dumps(event)},
        )
    db.commit()
    db.close()

    insert = migrations.insert_tags

    def interrupt(db, event):
        insert(db, event)
        raise RuntimeError("interrupted")

    with monkeypatch.context() as patch:
        patch.setattr(migrations, "insert_tags", interrupt)
        with pytest.raises(RuntimeError, match="interrupted"):
            migrations.migrate(path, workers_stopped=True)
    db = sqlite3.connect(path)
    assert db.execute("PRAGMA user_version").fetchone()[0] == 1
    assert not db.execute("SELECT 1 FROM sqlite_master WHERE name='event_tags'").fetchone()
    db.close()

    for _ in range(2):
        migrations.migrate(path, workers_stopped=True)
        store = Store(path)
        assert store.db.execute("SELECT count(*) FROM event_tags").fetchone()[0] == len(events)
        assert store.query([{"#t": ["quiz"]}], 10) == events[::-1]
        store.close()


def test_tag_query_uses_index(store):
    sql = []
    store.db.set_trace_callback(sql.append)
    store.query([{"#t": ["common", "quiz"]}], 500)
    store.db.set_trace_callback(None)
    plan = [r[3] for r in store.db.execute("EXPLAIN QUERY PLAN " + sql[0])]
    assert any("tags_lookup" in step for step in plan), plan
    assert not any("SCAN events" in step for step in plan), plan


def test_failed_feed_write_rolls_back_replacement_and_tags(store):
    old = note(1, [["t", "old"]], 3)
    new = note(2, [["t", "new"]], 3)
    assert store.add_event(old)
    store.db.execute("""
        CREATE TRIGGER fail_feed AFTER INSERT ON feed
        BEGIN SELECT RAISE(ABORT, 'feed failed'); END
    """)
    with pytest.raises(sqlite3.IntegrityError, match="feed failed"):
        store.add_event(new)
    assert store.query([{"#t": ["old"]}], 10) == [old]
    assert store.query([{"#t": ["new"]}], 10) == []
    assert [event for _, event, _ in store.feed_since(0)] == [old]
    store.db.execute("DROP TRIGGER fail_feed")
    assert store.add_event(new)
    assert store.query([{"#t": ["new"]}], 10) == [new]
    assert [event for _, event, _ in store.feed_since(0)] == [old, new]


def test_multi_value_index_orders_and_deduplicates_before_limit(store):
    first = note(1, [["t", "quiz"]])
    second = note(2, [["t", "common"]])
    third = note(3, [["t", "common"], ["t", "quiz"]])
    for event in (first, second, third):
        store.add_event(event)
    for extras in ([], ["unused"] * 600):
        assert store.query([{"#t": ["common", "quiz", *extras]}], 2) == [third, second]


def test_tag_time_bounds_are_inclusive_index_ranges(store):
    events = [note(i, [["t", "common"]]) for i in range(5)]
    for event in events:
        store.add_event(event)
    sql = []
    store.db.set_trace_callback(sql.append)
    found = store.query([{"#t": ["common"], "since": 1, "until": 3}], 10)
    store.db.set_trace_callback(None)
    assert found == events[3:0:-1]
    plan = [r[3] for r in store.db.execute("EXPLAIN QUERY PLAN " + sql[0])]
    assert any("tags_lookup" in step and step.count("tagged_at") == 2 for step in plan), plan


def test_author_query_probes_tags_by_event(store):
    one = note(1, [["t", "common"]])
    two = note(2, [["t", "common"], ["t", "quiz"]])
    other = {**note(3, [["t", "common"]]), "pubkey": "b" * 64}
    for event in (one, two, other):
        store.add_event(event)
    f = {"authors": [one["pubkey"]], "#t": ["common", "quiz"]}
    sql = []
    store.db.set_trace_callback(sql.append)
    assert store.query([f], 10) == [two, one]
    store.db.set_trace_callback(None)
    plan = [r[3] for r in store.db.execute("EXPLAIN QUERY PLAN " + sql[0])]
    assert any("events_pubkey" in step for step in plan), plan
    assert any("PRIMARY KEY (event_id=" in step for step in plan), plan


def test_reports_do_not_get_indexed(store):
    report = note(1, [["e", "post"]], 1984)
    assert store.add_event(report)
    assert store.has_event(report["id"])
    assert not store.db.execute("SELECT * FROM event_tags").fetchall()


def test_equal_times_use_lowest_id_before_limit_and_across_filters(store):
    a, b = [dict(note(i, [["t", "common"]]), created_at=10) for i in (1, 2)]
    for event in (b, a):
        store.add_event(event)
    assert store.query([{"#t": ["common"], "authors": [a["pubkey"]]}], 1) == [a]
    assert store.query([{"ids": [b["id"]]}, {"ids": [a["id"]]}], 2) == [a, b]


@pytest.mark.parametrize("extra", [{}, {"authors": ["a" * 64]}, {"#t": ["quiz", "common"]}])
def test_expired_tag_matches_do_not_consume_limit(store, extra):
    now = 100
    store.now = lambda: now
    older = note(1, [["t", "quiz"]])
    newest = note(2, [["t", "quiz"], ["t", "common"], ["expiration", "101"]])
    store.add_event(older)
    store.add_event(newest)
    filters = [{"#t": ["quiz"], "limit": 1, **extra}]
    assert store.query(filters, 10) == [newest]
    now = 101
    assert store.query(filters, 10) == [older]


def test_expiration_backfill_and_replacement(tmp_path):
    path = str(tmp_path / "old.db")
    expiring = note(1, [["t", "quiz"], ["expiration", "50"], ["expiration", "200"]], kind=3)
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE events (id TEXT PRIMARY KEY, pubkey, created_at, kind, raw)")
        db.execute(
            "INSERT INTO events VALUES (:id, :pubkey, :created_at, :kind, :raw)",
            {**expiring, "raw": json.dumps(expiring)},
        )
    db.close()
    for _ in range(2):
        migrations.migrate(path, workers_stopped=True)
        store = Store(path, now=lambda: 50)
        try:
            assert store.has_event(expiring["id"])
            assert store.query([{"#t": ["quiz"]}], 1) == []
        finally:
            store.close()

    store = Store(path, now=lambda: 50)
    try:
        replacement = note(2, [["t", "quiz"]], kind=3)
        assert store.add_event(replacement)
        assert store.query([{"#t": ["quiz"]}], 1) == [replacement]
    finally:
        store.close()
