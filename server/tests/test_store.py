import json
import sqlite3

import pytest

from chaupal.events import sign_event
from chaupal.store import Store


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
