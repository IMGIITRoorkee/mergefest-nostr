import json

from chaupal.store import REPOST_KIND, Store


def _event(event_id: str, kind: int, content: str, tags: list | None = None, created_at: int = 100):
    return {
        "id": event_id,
        "pubkey": "a" * 64,
        "created_at": created_at,
        "kind": kind,
        "tags": tags or [],
        "content": content,
        "sig": "b" * 128,
    }


def test_hiding_original_hides_and_restores_reposts(tmp_path):
    store = Store(tmp_path / "relay.db")
    original = _event("1" * 64, 1, "Department notice", created_at=100)
    repost = _event(
        "2" * 64,
        REPOST_KIND,
        json.dumps(original),
        tags=[["e", original["id"]]],
        created_at=101,
    )
    unrelated = _event("3" * 64, 1, "Other note", created_at=102)

    for ev in (original, repost, unrelated):
        store.add_event(ev)

    assert store.set_hidden(original["id"], True) is True
    ids = {ev["id"] for ev in store.query([{}], max_limit=50)}
    assert original["id"] not in ids
    assert repost["id"] not in ids
    assert unrelated["id"] in ids
    assert store.is_event_hidden(repost) is True

    assert store.set_hidden(original["id"], False) is True
    ids_after = {ev["id"] for ev in store.query([{}], max_limit=50)}
    assert original["id"] in ids_after
    assert repost["id"] in ids_after
    assert store.is_event_hidden(repost) is False

