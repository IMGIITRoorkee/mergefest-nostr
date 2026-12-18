import json
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor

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


def _race_two(connections, operation):
    barrier = threading.Barrier(len(connections))

    def run(connection):
        barrier.wait()
        return operation(connection)

    with ThreadPoolExecutor(max_workers=len(connections)) as pool:
        return list(pool.map(run, connections))


def test_schedule_storage_is_private_scoped_and_duplicate_safe(store, new_key):
    first = sign_event(new_key(), 1, "private one", created_at=1000)
    second = sign_event(new_key(), 1, "private two", created_at=1000)
    assert store.schedule_event(first, 2000, 1000, 2)
    assert not store.schedule_event(first, 2000, 1000, 2)
    assert store.schedule_event(second, 2000, 1000, 2)
    assert [row["id"] for row in store.scheduled_for_author(first["pubkey"])] == [first["id"]]
    assert store.query([{}], 10) == []


def test_schedule_pending_limit_is_atomic(store, new_key):
    key = new_key()
    first = sign_event(key, 1, "one", created_at=1000)
    second = sign_event(key, 1, "two", created_at=1001)
    assert store.schedule_event(first, 2000, 1000, 1)
    with pytest.raises(ValueError, match="pending schedule limit"):
        store.schedule_event(second, 2001, 1000, 1)


def test_schedule_replacement_is_atomic_at_pending_limit(store, new_key):
    key = new_key()
    old = sign_event(key, 1, "old", created_at=1000)
    replacement = sign_event(key, 1, "replacement", created_at=1001)
    assert store.schedule_event(old, 2000, 1000, 1)
    assert store.schedule_event(replacement, 3000, 1001, 1, supersedes=old["id"])
    rows = store.scheduled_for_author(old["pubkey"])
    assert [(row["id"], row["status"]) for row in rows] == [
        (old["id"], "cancelled"),
        (replacement["id"], "pending"),
    ]


def test_schedule_cancel_wins_before_claim_and_cannot_cancel_after_claim(store, new_key):
    event = sign_event(new_key(), 1, "cancel me", created_at=1000)
    store.schedule_event(event, 2000, 1000, 2)
    assert store.cancel_schedule(event["id"], event["pubkey"], 1999) == "cancelled"
    assert store.claim_due_schedule(2000) is None
    assert store.cancel_schedule(event["id"], event["pubkey"], 2000) == "cancelled"

    other = sign_event(new_key(), 1, "claim me", created_at=1000)
    store.schedule_event(other, 2000, 1000, 2)
    assert store.claim_due_schedule(1999) is None
    claimed = store.claim_due_schedule(2000)
    assert claimed["id"] == other["id"]
    assert store.cancel_schedule(other["id"], other["pubkey"], 2000) == "publishing"


def test_schedule_author_scoping_and_finish_publication_are_idempotent(store, new_key):
    key = new_key()
    event = sign_event(key, 1, "publish me", created_at=1000)
    previous = sign_event(key, 1, "previous", created_at=900)
    store.schedule_event(previous, 1900, 900, 2)
    store.schedule_event(event, 2000, 1000, 2, supersedes=previous["id"])
    assert store.scheduled_for_author("f" * 64) == []
    rows = store.scheduled_for_author(event["pubkey"])
    assert rows[1]["supersedes"] == previous["id"]
    claim = store.claim_due_schedule(2000)
    assert claim["id"] == event["id"]
    store.finish_schedule(event["id"], "published", 2001, claim["claim_token"])
    store.finish_schedule(event["id"], "published", 2002, claim["claim_token"])
    assert store.has_event(event["id"])
    assert len(store.query([{"ids": [event["id"]]}], 10)) == 1
    final = {row["id"]: row for row in store.scheduled_for_author(event["pubkey"])}
    assert final[event["id"]]["status"] == "published"


def test_separate_connections_claim_one_due_schedule_once(store, settings, member_key):
    other = Store(settings.db_path)
    event = sign_event(member_key, 1, "one claim")
    store.schedule_event(event, 2000, 1000, 20)
    try:
        claims = _race_two((store, other), lambda connection: connection.claim_due_schedule(2000))
        assert sum(claim is not None for claim in claims) == 1
    finally:
        other.close()


def test_schedule_lease_expiry_can_be_recovered_by_another_connection(store, settings, member_key):
    other = Store(settings.db_path)
    event = sign_event(member_key, 1, "recover expired lease")
    store.schedule_event(event, 2000, 1000, 20)
    claim = store.claim_due_schedule(2000, lease_seconds=10)
    try:
        assert other.claim_due_schedule(2005) is None
        assert other.recover_publishing_schedules(2010) == 1
        recovered = other.claim_due_schedule(2010)
        assert recovered["id"] == event["id"]
        assert recovered["claim_token"] != claim["claim_token"]
    finally:
        other.close()


def test_schedule_crash_recovery_after_restart_is_idempotent(store, settings, member_key):
    event = sign_event(member_key, 1, "restart recovery")
    store.schedule_event(event, 2000, 1000, 20)
    abandoned = store.claim_due_schedule(2000, lease_seconds=5)
    assert abandoned["id"] == event["id"]
    store.close()

    restarted = Store(settings.db_path)
    try:
        assert restarted.recover_publishing_schedules(2005) == 1
        claim = restarted.claim_due_schedule(2005)
        assert claim["id"] == event["id"]
        assert claim["raw"] == abandoned["raw"]
        assert restarted.finish_schedule(event["id"], "published", 2006, claim["claim_token"])
        assert restarted.has_event(event["id"])
        assert not restarted.finish_schedule(event["id"], "published", 2007, claim["claim_token"])
    finally:
        restarted.close()


def test_old_schedule_schema_migrates_retry_columns_without_losing_rows(tmp_path):
    path = str(tmp_path / "old-schedules.db")
    db = sqlite3.connect(path)
    db.execute(
        "CREATE TABLE scheduled_events (id TEXT PRIMARY KEY,pubkey TEXT NOT NULL,"
        "publish_at INTEGER NOT NULL,raw TEXT NOT NULL,status TEXT NOT NULL,supersedes TEXT,"
        "created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,claim_token TEXT,"
        "lease_expires_at INTEGER)"
    )
    db.execute(
        "INSERT INTO scheduled_events VALUES(?,?,?,?,?,?,?,?,?,?)",
        ("a" * 64, "b" * 64, 2000, "{}", "pending", None, 1000, 1000, None, None),
    )
    db.commit()
    db.close()

    upgraded = Store(path)
    try:
        columns = {
            row["name"] for row in upgraded.db.execute("PRAGMA table_info(scheduled_events)")
        }
        row = upgraded.db.execute("SELECT retry_at,attempts FROM scheduled_events").fetchone()
        assert {"retry_at", "attempts"} <= columns
        assert tuple(row) == (0, 0)
        assert upgraded.db.execute("SELECT id FROM scheduled_events").fetchone()[0] == "a" * 64
    finally:
        upgraded.close()
