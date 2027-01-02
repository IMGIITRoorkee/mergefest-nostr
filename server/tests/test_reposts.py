import json

from chaupal.events import check_event, check_expiration, sign_event


def repost(secret, original, content=None):
    content = json.dumps(original) if content is None else content
    tags = [["e", original["id"]], ["p", original["pubkey"]]]
    return sign_event(secret, 6, content, tags)


def test_hidden_original_stays_hidden_in_reposts(store, member_key):
    original = sign_event(member_key, 1, "Notice")
    full = repost(member_key, original)
    empty = repost(member_key, original, "")
    for event in (original, full, empty):
        store.add_event(event)
    assert len(store.query([{"kinds": [6]}], 10)) == 2

    store.set_hidden(original["id"], True)

    assert store.query([{"kinds": [6]}], 10) == []
    assert store.is_event_hidden(full)
    assert store.is_event_hidden(empty)


def test_reposts_of_a_deleted_post_are_removed(store, member_key):
    original = sign_event(member_key, 1, "Notice")
    full = repost(member_key, original)
    empty = repost(member_key, original, "")
    for event in (original, full, empty):
        store.add_event(event)

    store.add_event(sign_event(member_key, 5, "", [["e", original["id"]]]))

    assert store.query([{"kinds": [6]}], 10) == []
    # Nobody can bring the copy back by reposting it again.
    assert not store.add_event(full)
    assert store.query([{"kinds": [6]}], 10) == []


def test_deleting_reads_only_the_reposts_of_that_post(store, member_key):
    original = sign_event(member_key, 1, "Notice")
    other = sign_event(member_key, 1, "Another notice")
    unrelated = repost(member_key, other)
    for event in (original, other, unrelated, repost(member_key, original)):
        store.add_event(event)
    # Reading this row would fail, so the deletion must not look at it.
    with store.db:
        store.db.execute("UPDATE events SET raw = 'broken' WHERE id = ?", (unrelated["id"],))

    store.add_event(sign_event(member_key, 5, "", [["e", original["id"]]]))

    left = store.db.execute("SELECT id FROM events WHERE kind = 6").fetchall()
    assert [row["id"] for row in left] == [unrelated["id"]]


def test_a_repost_must_name_the_post_it_carries(member_key):
    original = sign_event(member_key, 1, "Notice")
    other = sign_event(member_key, 1, "Another notice")
    assert check_event(repost(member_key, original)) is None
    assert check_event(repost(member_key, original, "")) is None

    for tags, content in (
        ([], json.dumps(original)),
        ([], ""),
        ([["e", other["id"]]], json.dumps(original)),
        ([["e", original["id"]], ["e", other["id"]]], json.dumps(original)),
        ([["e", original["id"]]], "not a post"),
        # Changing the author would stop a deletion from finding the copy.
        ([["e", original["id"]]], json.dumps({**original, "pubkey": "0" * 64})),
        # A repost inside a repost would carry a post no "e" tag names.
        ([["e", repost(member_key, original)["id"]]], json.dumps(repost(member_key, original))),
    ):
        assert check_event(sign_event(member_key, 6, content, tags)) is not None, (tags, content)


def test_a_repost_expires_with_the_post_it_carries(store, member_key):
    now = int(store.now())
    original = sign_event(member_key, 1, "Notice", [["expiration", str(now + 100)]])
    full = repost(member_key, original)
    store.add_event(full)
    assert len(store.query([{"kinds": [6]}], 10)) == 1
    assert check_expiration(full, now + 200) == "event has expired"

    store.now = lambda: now + 200
    assert store.query([{"kinds": [6]}], 10) == []
