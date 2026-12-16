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
