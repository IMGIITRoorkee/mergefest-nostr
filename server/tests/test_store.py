import json
import sqlite3
import threading

import pytest

from chaupal import store as store_module
from chaupal.events import sign_event
from chaupal.store import REPORT_KIND, Store


@pytest.mark.parametrize("kind", [0, 3, 10000, 19999])
def test_replacement_is_per_author_and_kind(store, new_key, kind):
    key = new_key()
    old = sign_event(key, kind, "old", [["d", "a"]], 1000)
    new = sign_event(key, kind, "new", [["d", "b"]], 2000)
    other = sign_event(new_key(), kind, "other", created_at=1500)
    different_kind = sign_event(key, 10001, "different", created_at=1200)
    for event in (old, other, different_kind, new):
        assert store.add_event(event)
    assert not store.add_event(old)
    assert store.query([{}], 10) == [new, other, different_kind]
    assert store.query([{"ids": [old["id"]]}], 10) == []


@pytest.mark.parametrize("kind", [0, 30000])
def test_lowest_id_wins_a_tie(store, new_key, kind):
    key = new_key()
    events = [sign_event(key, kind, text, [["d", "club"]], 1000) for text in ("a", "b")]
    winner, loser = sorted(events, key=lambda event: event["id"])
    assert store.add_event(loser)
    assert store.add_event(winner)
    assert not store.add_event(loser)
    assert store.query([{}], 10) == [winner]


@pytest.mark.parametrize("kind", [30000, 39999])
def test_addressable_events_use_the_first_d_tag(store, new_key, kind):
    key = new_key()
    old = sign_event(key, kind, "old", [["t", "quiz"], ["d", "a"], ["d", "b"]], 1000)
    other = sign_event(key, kind, "other", [["d", "b"]], 1500)
    new = sign_event(key, kind, "new", [["d", "a"]], 2000)
    for event in (old, other, new):
        store.add_event(event)
    assert not store.add_event(old)
    assert store.query([{}], 10) == [new, other]


def test_missing_and_empty_d_tags_share_an_address(store, new_key):
    key = new_key()
    for i, tags in enumerate(([], [["d"]], [["d", ""]])):
        event = sign_event(key, 30000, "list", tags, i)
        store.add_event(event)
    assert store.query([{}], 10) == [event]


@pytest.mark.parametrize("kind", [1, 9999, 40000])
def test_regular_events_keep_both_versions(store, new_key, kind):
    key = new_key()
    events = [sign_event(key, kind, "note", created_at=t) for t in (2000, 1000)]
    for event in events:
        assert store.add_event(event)
    assert store.query([{}], 10) == events


def test_search_threshold_is_applied_before_limit(store, new_key):
    key = new_key()
    weak = sign_event(key, 1, ("alpha " * 40) + "noise", created_at=2000)
    strong = sign_event(key, 1, "alpha beta gamma", created_at=1000)
    store.add_event(weak)
    store.add_event(strong)
    for i in range(30):
        event = sign_event(new_key(), 2, f"beta gamma delta common{i}", created_at=3000 + i)
        store.add_event(event)

    fts_query = '"alpha" OR "beta" OR "gamma" OR "delta"'
    best_raw_match = store.db.execute(
        "SELECT events.id FROM events "
        "JOIN events_fts ON events.id = events_fts.id "
        "WHERE events_fts MATCH ? ORDER BY bm25(events_fts) ASC LIMIT 1",
        (fts_query,),
    ).fetchone()[0]
    # Without the threshold in SQL, weak consumes limit=1 before Python can reject it.
    assert best_raw_match == weak["id"]
    assert store.query(
        [{"kinds": [1], "search": "alpha beta gamma delta", "limit": 1}], 10
    ) == [strong]


@pytest.mark.parametrize("kind", [0, 3, 30000])
def test_existing_database_only_returns_current_events(tmp_path, new_key, kind):
    path = str(tmp_path / "old.db")
    key = new_key()
    old = sign_event(key, kind, "old", [["d", "a"]], 1000)
    new = sign_event(key, kind, "new", [["d", "a"]], 2000)
    note = sign_event(key, 1, "note", created_at=1500)
    ephemeral = sign_event(key, 20000, "typing")
    db = sqlite3.connect(path)
    db.execute("CREATE TABLE events (id TEXT PRIMARY KEY, pubkey, created_at, kind, raw)")
    for event in (old, new, note, ephemeral):
        db.execute(
            "INSERT INTO events VALUES (:id, :pubkey, :created_at, :kind, :raw)",
            {**event, "raw": json.dumps(event)},
        )
    db.commit()
    db.close()

    store = Store(path)
    assert store.query([{}], 10) == [new, note]
    store.close()

    store = Store(path)
    assert not store.add_event(old)
    assert store.query([{}], 10) == [new, note]
    store.close()


def test_expired_events_do_not_use_up_limit(tmp_path, new_key):
    current = 2000
    store = Store(str(tmp_path / "exp.db"), now=lambda: current)
    try:
        key = new_key()
        valid = [sign_event(key, 1, f"valid {i}", created_at=1000 + i) for i in range(5)]
        expired = [
            sign_event(key, 1, f"expired {i}", [["expiration", "1999"]], created_at=1005 + i)
            for i in range(5)
        ]
        for event in valid + expired:
            store.add_event(event)

        assert store.query([{"limit": 5}], 10) == list(reversed(valid))
    finally:
        store.close()


# --- The feed, for running several processes -------------------------------------------------


def test_new_events_go_in_the_feed_once(store, member_key):
    start = store.latest_seq()
    post = sign_event(member_key, 1, "hello")
    assert store.add_event(post)
    assert not store.add_event(post)  # a duplicate adds nothing
    ephemeral = sign_event(member_key, 20001, "typing")
    assert store.add_event(ephemeral)
    rows = store.feed_since(start)
    assert [(event, visibility) for _, event, visibility in rows] == [
        (post, None),
        (ephemeral, None),
    ]
    assert store.latest_seq() == rows[-1][0]
    assert not store.has_event(ephemeral["id"])


def test_reports_are_saved_but_never_go_in_the_feed(store, member_key):
    start = store.latest_seq()
    post = sign_event(member_key, 1, "hello")
    store.add_event(post)
    report = sign_event(member_key, REPORT_KIND, "", [["e", post["id"], "spam"]])
    assert store.add_event(report)
    assert store.has_event(report["id"])
    assert [event["id"] for _, event, _ in store.feed_since(start)] == [post["id"]]


def test_superseded_events_stay_out_of_the_feed(store, member_key):
    newer = sign_event(member_key, 0, '{"name": "new"}', created_at=2000)
    older = sign_event(member_key, 0, '{"name": "old"}', created_at=1000)
    store.add_event(newer)
    start = store.latest_seq()
    assert not store.add_event(older)
    assert store.feed_since(start) == []


def test_hiding_changes_the_visibility_version_for_every_process(settings, store, member_key):
    other = Store(settings.db_path)  # another process on the same database
    try:
        post = sign_event(member_key, 1, "hello")
        store.add_event(post)
        before = other.visibility_version()
        assert before == store.visibility_version()
        start = other.latest_seq()
        assert store.set_hidden(post["id"], True)
        after = other.visibility_version()
        assert after != before
        assert other.feed_since(start) == [(start + 1, None, after)]
        # Unknown posts change nothing.
        assert not store.set_hidden("0" * 64, True)
        assert other.visibility_version() == after
    finally:
        other.close()


def test_snapshot_lines_up_saved_events_with_the_feed(store, member_key):
    first = sign_event(member_key, 1, "first")
    store.add_event(first)
    seq, version, events = store.snapshot([{"kinds": [1]}], 100)
    assert events == [first]
    assert seq == store.latest_seq()
    assert version == store.visibility_version()
    second = sign_event(member_key, 1, "second")
    store.add_event(second)
    assert [event for _, event, _ in store.feed_since(seq)] == [second]


def test_old_feed_rows_are_pruned_and_remembered(store, member_key):
    for i in range(3):
        store.add_event(sign_event(member_key, 1, f"post {i}"))
    last = store.latest_seq()
    store.prune_feed(keep_seconds=60)
    assert store.pruned_upto() == 0
    assert len(store.feed_since(0)) == 3
    store.prune_feed(keep_seconds=-1)
    assert store.feed_since(0) == []
    assert store.pruned_upto() == last
    assert store.latest_seq() == last  # numbering carries on after pruning


def test_the_database_uses_wal(store):
    assert store.db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"


def test_switching_to_wal_retries_while_the_database_is_locked(tmp_path, monkeypatch):
    monkeypatch.setattr(store_module, "BUSY_SECONDS", 0.05)
    monkeypatch.setattr(store_module, "WAL_RETRY_SECONDS", 0.05)
    path = str(tmp_path / "new.db")
    holder = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
    holder.execute("CREATE TABLE starting (x)")
    holder.execute("BEGIN EXCLUSIVE")  # another process, in the middle of starting up

    monkeypatch.setattr(store_module, "WAL_TRIES", 1)
    with pytest.raises(sqlite3.OperationalError, match="locked"):
        Store(path)

    monkeypatch.setattr(store_module, "WAL_TRIES", 50)
    release = threading.Timer(0.5, lambda: holder.execute("COMMIT"))
    release.start()
    try:
        opened = Store(path)
    finally:
        release.join()
        holder.close()
    assert opened.db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    opened.close()
