import json

from chaupal.events import sign_event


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
