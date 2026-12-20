import time

from chaupal.events import check_event
from chaupal.polls import POLL, VOTE
from chaupal.seed import MEMBERS, POSTS, sample_events, seed


def test_seed_adds_valid_signed_data(store):
    keys = seed(store)
    assert set(keys) == {handle for handle, *_ in MEMBERS}
    events = store.query([{}], 100)
    polls = store.query([{"kinds": [POLL]}], 10)
    assert len(polls) == 2
    lunch, quiz = [store.poll(event["id"]) for event in polls]
    assert quiz.end < time.time() < lunch.end
    assert not lunch.multiple and quiz.multiple
    assert quiz.results(store.poll_votes(quiz.id), None)["counts"] == {"music": 2, "sport": 1}
    assert len(store.query([{"kinds": [VOTE]}], 10)) == 2
    assert len(events) == len(MEMBERS) + len(POSTS) + len(sample_events()) + 4
    assert all(check_event(event) is None for event in events)
    assert all(store.member(event["pubkey"]) for event in events)
