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


# ------------------------------------------------------------- scheduled posts


def test_scheduled_post_is_private_until_released(store, new_key):
    key = new_key()
    store.add_member(sign_event(key, 1, "")["pubkey"], "scheduler")
    event = sign_event(key, 1, "quiz at 8", created_at=2000)
    assert store.schedule_event(event, 1000, 50)
    assert not store.schedule_event(event, 1000, 50)  # Sending it again changes nothing.
    assert store.query([{}], 10) == []
    assert store.feed_since(0) == []
    assert not store.has_event(event["id"])
    assert store.scheduled_for_author(event["pubkey"]) == [
        {"id": event["id"], "scheduled_at": 1000, "event": event}
    ]
    assert store.scheduled_for_author(new_key()) == []


def test_release_moves_the_exact_signed_event_into_events_and_feed(store, new_key):
    key = new_key()
    event = sign_event(key, 1, "quiz at 8", [["t", "quiz"]], created_at=2000)
    store.add_member(event["pubkey"], "scheduler")
    store.schedule_event(event, 1000, 50)

    assert store.release_due(1999) == []
    assert store.release_due(2000) == [event]
    assert store.query([{"ids": [event["id"]]}], 10) == [event]
    assert [row[1] for row in store.feed_since(0)] == [event]
    assert store.scheduled_for_author(event["pubkey"]) == []
    # Once released, it is gone from the schedule and can't go out again.
    assert store.release_due(9999) == []
    assert len(store.feed_since(0)) == 1


def test_released_scheduled_post_is_found_by_tag_filter(store, new_key):
    event = sign_event(new_key(), 1, "quiz at 8", [["t", "quiz"]], created_at=2000)
    store.add_member(event["pubkey"], "scheduler")
    assert store.schedule_event(event, 1000, 50)

    assert store.release_due(2000) == [event]
    assert store.query([{"#t": ["quiz"]}], 10) == [event]


def test_scheduled_event_cannot_be_added_early_through_the_normal_store_path(store, new_key):
    key = new_key()
    event = sign_event(key, 1, "still private", created_at=2000)
    store.add_member(event["pubkey"], "scheduler")
    store.schedule_event(event, 1000, 50)

    assert not store.add_event(event)
    assert store.is_scheduled(event["id"])
    assert not store.has_event(event["id"])
    assert store.feed_since(0) == []


def test_release_uses_the_signed_created_at_as_its_only_schedule_time(store, new_key):
    key = new_key()
    event = sign_event(key, 1, "dated for 8", created_at=3000)
    store.add_member(event["pubkey"], "scheduler")
    store.schedule_event(event, 1000, 50)
    assert store.release_due(2500) == []
    assert store.release_due(3000) == [event]


def test_release_due_does_not_take_a_write_lock_when_nothing_is_due(store, settings):
    other = Store(settings.db_path)
    other.db.execute("BEGIN IMMEDIATE")
    try:
        store.db.execute("PRAGMA busy_timeout = 0")
        assert store.release_due(2000) == []
    finally:
        other.db.rollback()
        other.close()


def test_release_drops_posts_of_people_who_are_no_longer_members(store, new_key):
    key = new_key()
    event = sign_event(key, 1, "left before it went out", created_at=2000)
    store.add_member(event["pubkey"], "leaver")
    store.schedule_event(event, 1000, 50)
    store.remove_member("leaver")
    assert store.release_due(2000) == []
    assert not store.has_event(event["id"])
    assert store.scheduled_for_author(event["pubkey"]) == []


def test_crash_before_commit_leaves_the_post_waiting(store, new_key, monkeypatch):
    key = new_key()
    event = sign_event(key, 1, "interrupted", created_at=2000)
    store.add_member(event["pubkey"], "scheduler")
    store.schedule_event(event, 1000, 50)

    def crash(_event):
        raise RuntimeError("killed before the commit")

    monkeypatch.setattr(store, "_add_event_in_transaction", crash)
    with pytest.raises(RuntimeError):
        store.release_due(2000)
    monkeypatch.undo()
    # The delete was rolled back with everything else.
    assert [row["id"] for row in store.scheduled_for_author(event["pubkey"])] == [event["id"]]
    assert not store.has_event(event["id"]) and store.feed_since(0) == []
    assert store.release_due(2000) == [event]


def test_cancel_and_release_never_both_win(store, new_key):
    key = new_key()
    cancelled = sign_event(key, 1, "cancelled in the last second", created_at=2000)
    released = sign_event(key, 1, "released first", created_at=2000)
    store.add_member(cancelled["pubkey"], "scheduler")
    store.schedule_event(cancelled, 1000, 50)
    store.schedule_event(released, 1000, 50)

    assert store.cancel_scheduled(cancelled["id"], cancelled["pubkey"]) == "cancelled"
    assert store.release_due(2000) == [released]
    assert not store.has_event(cancelled["id"])
    assert store.cancel_scheduled(released["id"], released["pubkey"]) == "published"
    assert store.cancel_scheduled(cancelled["id"], cancelled["pubkey"]) == "missing"
    # Someone else can't cancel, or learn that a post exists.
    other = sign_event(new_key(), 1, "")["pubkey"]
    assert store.cancel_scheduled(released["id"], other) == "missing"


def test_two_connections_release_a_post_once(store, settings, new_key):
    key = new_key()
    event = sign_event(key, 1, "raced", created_at=2000)
    store.add_member(event["pubkey"], "scheduler")
    store.schedule_event(event, 1000, 50)
    others = [Store(settings.db_path) for _ in range(4)]
    barrier = threading.Barrier(len(others))
    results = []

    def release(other):
        barrier.wait()
        results.append(other.release_due(2000))

    threads = [threading.Thread(target=release, args=(other,)) for other in others]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    for other in others:
        other.close()
    assert sorted(len(result) for result in results) == [0, 0, 0, 1]
    assert len(store.feed_since(0)) == 1


def test_pending_limit_counts_only_waiting_posts(store, new_key):
    key = new_key()
    first = sign_event(key, 1, "one", created_at=2000)
    second = sign_event(key, 1, "two", created_at=2000)
    store.add_member(first["pubkey"], "scheduler")
    assert store.schedule_event(first, 1000, 1)
    with pytest.raises(ValueError, match="at most 1 scheduled"):
        store.schedule_event(second, 1000, 1)
    assert store.release_due(2000) == [first]
    assert store.schedule_event(second, 2000, 1)


def test_supersedes_replaces_a_waiting_post_atomically(store, new_key):
    key = new_key()
    old = sign_event(key, 1, "old", created_at=2000)
    new = sign_event(key, 1, "new", created_at=3000)
    store.add_member(old["pubkey"], "scheduler")
    store.schedule_event(old, 1000, 1)
    # At the limit, the replacement still fits, because the old one goes in the same step.
    assert store.schedule_event(new, 1001, 1, supersedes=old["id"])
    assert [row["id"] for row in store.scheduled_for_author(old["pubkey"])] == [new["id"]]
    assert store.release_due(5000) == [new]
    assert not store.has_event(old["id"])


def test_supersedes_fails_when_the_old_post_already_went_out(store, new_key):
    key = new_key()
    old = sign_event(key, 1, "old", created_at=2000)
    new = sign_event(key, 1, "new", created_at=3000)
    store.add_member(old["pubkey"], "scheduler")
    store.schedule_event(old, 1000, 50)
    store.release_due(2000)
    with pytest.raises(ValueError, match="no longer scheduled"):
        store.schedule_event(new, 2001, 50, supersedes=old["id"])
    assert store.scheduled_for_author(old["pubkey"]) == []
    with pytest.raises(ValueError, match="already been published"):
        store.schedule_event(old, 2001, 50)
