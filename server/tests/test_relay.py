import json
import time

import pytest

from chaupal import store as store_module
from chaupal.events import public_key, sign_event


def send(ws, *message):
    ws.send_text(json.dumps(list(message)))


def receive(ws):
    return json.loads(ws.receive_text())


def test_member_can_post(client, member_key):
    event = sign_event(member_key, 1, "hello")
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", event)
        assert receive(ws) == ["OK", event["id"], True, ""]


def test_non_member_cannot_post(client, new_key):
    event = sign_event(new_key(), 1, "hello")
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", event)
        assert receive(ws) == [
            "OK",
            event["id"],
            False,
            "restricted: only members can post here",
        ]


def test_invalid_event_is_refused(client, member_key):
    event = sign_event(member_key, 1, "hello")
    event["content"] = "changed"
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", event)
        ok = receive(ws)
        assert ok[:3] == ["OK", event["id"], False]
        assert ok[3].startswith("invalid:")


def test_duplicate_is_accepted_but_not_saved_twice(client, member_key, store):
    event = sign_event(member_key, 1, "hello")
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", event)
        receive(ws)
        send(ws, "EVENT", event)
        assert receive(ws) == ["OK", event["id"], True, "duplicate: already have this event"]
    assert len(store.query([{}], 100)) == 1


def test_req_returns_saved_events_newest_first_then_eose(client, member_key, store):
    old = sign_event(member_key, 1, "old", created_at=1000)
    new = sign_event(member_key, 1, "new", created_at=2000)
    profile = sign_event(member_key, 0, "{}", created_at=3000)
    for event in (old, new, profile):
        store.add_event(event)

    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "feed", {"kinds": [1]})
        assert receive(ws) == ["EVENT", "feed", new]
        assert receive(ws) == ["EVENT", "feed", old]
        assert receive(ws) == ["EOSE", "feed"]


def test_req_limit(client, member_key, store):
    for i in range(5):
        store.add_event(sign_event(member_key, 1, f"post {i}", created_at=1000 + i))
    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "feed", {"limit": 2})
        assert receive(ws)[2]["content"] == "post 4"
        assert receive(ws)[2]["content"] == "post 3"
        assert receive(ws) == ["EOSE", "feed"]


def test_profile_updates_ignore_late_events(client, member_key):
    old = sign_event(member_key, 0, '{"name":"Quiz"}', created_at=1000)
    new = sign_event(member_key, 0, '{"name":"Quiz Club"}', created_at=2000)
    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "live", {"kinds": [0]})
        assert receive(ws) == ["EOSE", "live"]
        for event in (old, new):
            send(ws, "EVENT", event)
            assert receive(ws) == ["OK", event["id"], True, ""]
            assert receive(ws) == ["EVENT", "live", event]

        send(ws, "EVENT", new)
        assert receive(ws) == ["OK", new["id"], True, "duplicate: already have this event"]
        send(ws, "EVENT", old)
        assert receive(ws)[:3] == ["OK", old["id"], False]
        send(ws, "REQ", "saved", {"kinds": [0]})
        assert receive(ws) == ["EVENT", "saved", new]
        assert receive(ws) == ["EOSE", "saved"]


def test_ephemeral_events_only_reach_live_subscribers(client, member_key):
    with client.websocket_connect("/") as reader, client.websocket_connect("/") as writer:
        send(reader, "REQ", "live", {"kinds": [20000, 29999]})
        assert receive(reader) == ["EOSE", "live"]
        for kind in (20000, 29999):
            event = sign_event(member_key, kind, "typing")
            send(writer, "EVENT", event)
            assert receive(writer) == ["OK", event["id"], True, ""]
            assert receive(reader) == ["EVENT", "live", event]

        send(reader, "REQ", "saved", {})
        assert receive(reader) == ["EOSE", "saved"]


def test_new_events_reach_open_subscriptions(client, member_key):
    with client.websocket_connect("/") as reader, client.websocket_connect("/") as writer:
        send(reader, "REQ", "quiz", {"#t": ["quiz"]})
        assert receive(reader) == ["EOSE", "quiz"]

        quiz = sign_event(member_key, 1, "Quiz on Friday", [["t", "quiz"]])
        send(writer, "EVENT", quiz)
        assert receive(writer)[2] is True
        assert receive(reader) == ["EVENT", "quiz", quiz]


def test_close_stops_a_subscription(client, member_key):
    with client.websocket_connect("/") as reader, client.websocket_connect("/") as writer:
        send(reader, "REQ", "all", {})
        assert receive(reader) == ["EOSE", "all"]
        send(reader, "CLOSE", "all")

        send(writer, "EVENT", sign_event(member_key, 1, "anyone there?"))
        receive(writer)

        # If the subscription were still open, the event would arrive before this EOSE.
        send(reader, "REQ", "check", {"kinds": [99]})
        assert receive(reader) == ["EOSE", "check"]


def test_bad_filter_closes_the_subscription(client):
    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "feed", {"kinds": "1"})
        assert receive(ws) == ["CLOSED", "feed", "invalid: kinds must be a list of numbers"]


def test_bad_filter_also_closes_an_open_subscription_with_that_id(client, member_key):
    with client.websocket_connect("/") as reader, client.websocket_connect("/") as writer:
        send(reader, "REQ", "a", {})
        assert receive(reader) == ["EOSE", "a"]
        send(reader, "REQ", "a", {"kinds": "1"})
        assert receive(reader) == ["CLOSED", "a", "invalid: kinds must be a list of numbers"]

        send(writer, "EVENT", sign_event(member_key, 1, "anyone there?"))
        receive(writer)

        # If the old "a" were still open, the event would arrive before this EOSE.
        send(reader, "REQ", "check", {"kinds": [99]})
        assert receive(reader) == ["EOSE", "check"]


def test_messages_that_make_no_sense(client):
    with client.websocket_connect("/") as ws:
        ws.send_text("hello")
        assert receive(ws) == ["NOTICE", "error: message is not JSON"]
        send(ws, "DANCE")
        assert receive(ws) == ["NOTICE", "error: can't handle this DANCE message"]


def test_binary_messages_are_refused(client):
    with client.websocket_connect("/") as ws:
        ws.send_bytes(b'["REQ", "feed", {}]')
        assert receive(ws) == ["NOTICE", "error: send text messages, not binary"]


def test_message_too_big(client, settings):
    with client.websocket_connect("/") as ws:
        ws.send_text("x" * (settings.max_message_bytes + 1))
        assert receive(ws) == ["NOTICE", "error: message is too big"]


def test_student_cannot_post_calendar_event(client, member_key):
    event = sign_event(
        member_key,
        31923,
        "Unofficial meetup",
        [["d", "meetup-1"], ["title", "Unofficial Meetup"], ["start", "1776600000"]],
    )
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", event)
        assert receive(ws) == [
            "OK",
            event["id"],
            False,
            "restricted: only clubs, bhawans, and departments can post calendar events",
        ]


def test_club_can_post_calendar_event(client, store, new_key):
    club_key = new_key()
    event = sign_event(
        club_key,
        31923,
        "Weekly quiz",
        [["d", "quiz-1"], ["title", "Weekly Quiz"], ["start", "1776600000"]],
    )
    store.add_member(event["pubkey"], "quizclub", role="club")
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", event)
        assert receive(ws) == ["OK", event["id"], True, ""]


def test_reports_are_stored_but_never_delivered(client, member_key, store, new_key):
    post = sign_event(new_key(), 1, "example", created_at=1)
    store.add_event(post)
    report = sign_event(member_key, 1984, "", [["e", post["id"], "spam"], ["p", post["pubkey"]]])
    filters = [
        {},
        {"ids": [report["id"]]},
        {"kinds": [1984]},
        {"authors": [report["pubkey"]]},
        {"#e": [post["id"]]},
        {"#p": [post["pubkey"]]},
    ]
    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "live", *filters)
        assert receive(ws) == ["EVENT", "live", post]
        assert receive(ws) == ["EOSE", "live"]
        send(ws, "EVENT", report)
        assert receive(ws) == ["OK", report["id"], True, ""]
        assert store.has_event(report["id"])
        # Each EOSE also checks no live report was queued after the acknowledgement.
        for filter_ in filters[1:]:
            send(ws, "REQ", "private", filter_)
            assert receive(ws) == ["EOSE", "private"]
        for query in ([{}], filters, [{"limit": 1}]):
            send(ws, "REQ", "all", *query)
            assert receive(ws) == ["EVENT", "all", post]
            assert receive(ws) == ["EOSE", "all"]


def test_hidden_post_survives_restart_and_republish(settings, store, member_key):
    from fastapi.testclient import TestClient

    from chaupal.app import create_app

    older = sign_event(member_key, 1, "still visible", created_at=1)
    post = sign_event(member_key, 1, "hidden", [["t", "example"]])
    store.add_event(older)
    store.add_event(post)
    assert store.set_hidden(post["id"], True)
    assert store.query([{"limit": 1}], 10) == [older]
    store.close()

    restarted = create_app(settings)
    try:
        with TestClient(restarted).websocket_connect("/") as ws:
            send(ws, "REQ", "feed", {"kinds": [1]})
            assert receive(ws) == ["EVENT", "feed", older]
            assert receive(ws) == ["EOSE", "feed"]
            send(ws, "EVENT", post)
            assert receive(ws)[:3] == ["OK", post["id"], True]
            send(ws, "REQ", "lookup", {"ids": [post["id"]]}, {"#t": ["example"]})
            assert receive(ws) == ["EOSE", "lookup"]
            assert restarted.state.store.set_hidden(post["id"], False)
            send(ws, "REQ", "restored", {"ids": [post["id"]]})
            assert receive(ws) == ["EVENT", "restored", post]
    finally:
        restarted.state.store.close()


# ------------------------------------------------------------ deletion (NIP-09)


def delete(secret, *event_ids):
    return sign_event(secret, 5, "", [["e", event_id] for event_id in event_ids])


def test_author_can_delete_own_post(client, member_key):
    post = sign_event(member_key, 1, "need a quiz teammate")
    deletion = delete(member_key, post["id"])
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", post)
        assert receive(ws) == ["OK", post["id"], True, ""]
        send(ws, "EVENT", deletion)
        assert receive(ws) == ["OK", deletion["id"], True, ""]

        send(ws, "REQ", "posts", {"kinds": [1]})
        assert receive(ws) == ["EOSE", "posts"]
        # The request itself is kept, so other apps learn the post was deleted.
        send(ws, "REQ", "deletions", {"kinds": [5]})
        assert receive(ws) == ["EVENT", "deletions", deletion]
        assert receive(ws) == ["EOSE", "deletions"]


def test_nobody_can_delete_someone_elses_post(client, store, member_key, new_key):
    post = sign_event(member_key, 1, "mine")
    store.add_event(post)
    rahul = new_key()
    store.add_member(public_key(rahul), "rahul")
    forged = delete(rahul, post["id"])
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", forged)
        assert receive(ws) == ["OK", forged["id"], True, ""]
        send(ws, "REQ", "posts", {"kinds": [1]})
        assert receive(ws) == ["EVENT", "posts", post]
        assert receive(ws) == ["EOSE", "posts"]
        # Rahul's request doesn't stop Meera sending her post again either.
        send(ws, "EVENT", post)
        assert receive(ws) == ["OK", post["id"], True, "duplicate: already have this event"]


def test_deleted_post_cannot_be_sent_again(client, store, member_key):
    post = sign_event(member_key, 1, "oops")
    store.add_event(post)
    store.add_event(delete(member_key, post["id"]))
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", post)
        assert receive(ws) == ["OK", post["id"], False, "blocked: deleted by its author"]
    assert not store.has_event(post["id"])


def test_deletion_that_arrives_first_still_blocks_the_post(client, store, member_key):
    post = sign_event(member_key, 1, "arrives late")
    store.add_event(delete(member_key, post["id"]))
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", post)
        assert receive(ws) == ["OK", post["id"], False, "blocked: deleted by its author"]


def test_deleting_a_deletion_has_no_effect(client, store, member_key):
    post = sign_event(member_key, 1, "gone")
    first = delete(member_key, post["id"])
    store.add_event(post)
    store.add_event(first)
    store.add_event(delete(member_key, first["id"]))
    assert store.has_event(first["id"])
    assert store.query([{"kinds": [1]}], 10) == []
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", first)
        assert receive(ws) == ["OK", first["id"], True, "duplicate: already have this event"]


def test_deletion_reaches_open_subscriptions(client, store, member_key):
    post = sign_event(member_key, 1, "live")
    store.add_event(post)
    deletion = delete(member_key, post["id"])
    with client.websocket_connect("/") as reader, client.websocket_connect("/") as writer:
        send(reader, "REQ", "feed", {"kinds": [1]}, {"kinds": [5], "limit": 0})
        assert receive(reader) == ["EVENT", "feed", post]
        assert receive(reader) == ["EOSE", "feed"]
        send(writer, "EVENT", deletion)
        assert receive(writer) == ["OK", deletion["id"], True, ""]
        assert receive(reader) == ["EVENT", "feed", deletion]


def test_deletions_survive_a_restart(settings, store, member_key):
    from chaupal.store import Store

    post = sign_event(member_key, 1, "gone for good")
    store.add_event(post)
    store.add_event(delete(member_key, post["id"]))
    store.close()

    reopened = Store(settings.db_path)
    try:
        assert reopened.is_deleted(post)
        assert not reopened.add_event(post)
    finally:
        reopened.close()


def profile(secret, name, created_at):
    return sign_event(secret, 0, json.dumps({"name": name}), created_at=created_at)


def test_old_version_of_a_deleted_profile_cannot_come_back(client, store, member_key):
    now = int(time.time())
    old = profile(member_key, "Meera", now - 200)
    new = profile(member_key, "Meera M", now - 100)
    store.add_event(old)
    store.add_event(new)
    store.add_event(delete(member_key, new["id"]))
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", old)
        assert receive(ws) == ["OK", old["id"], False, "blocked: deleted by its author"]
        send(ws, "REQ", "profiles", {"kinds": [0], "authors": [old["pubkey"]]})
        assert receive(ws) == ["EOSE", "profiles"]


def test_author_can_publish_a_new_version_after_deleting(client, store, member_key):
    now = int(time.time())
    first = profile(member_key, "Meera", now - 100)
    store.add_event(first)
    store.add_event(delete(member_key, first["id"]))
    again = profile(member_key, "Meera again", now + 60)
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", again)
        assert receive(ws) == ["OK", again["id"], True, ""]


def test_deletion_before_the_event_still_covers_older_versions(client, store, member_key):
    now = int(time.time())
    old = profile(member_key, "Meera", now - 200)
    new = profile(member_key, "Meera M", now - 100)
    store.add_event(delete(member_key, new["id"]))
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", new)
        assert receive(ws) == ["OK", new["id"], False, "blocked: deleted by its author"]
        send(ws, "EVENT", old)
        assert receive(ws) == ["OK", old["id"], False, "blocked: deleted by its author"]


def test_older_version_saved_before_the_deleted_one_arrives_is_removed(store, member_key):
    now = int(time.time())
    old = profile(member_key, "Meera", now - 200)
    new = profile(member_key, "Meera M", now - 100)
    store.add_event(delete(member_key, new["id"]))
    assert store.add_event(old)
    assert not store.add_event(new)
    assert not store.has_event(old["id"])


def test_deleting_one_calendar_event_leaves_others(store, member_key):
    now = int(time.time())
    quiz = sign_event(member_key, 31922, "Quiz", [["d", "quiz"]], now - 100)
    movie = sign_event(member_key, 31922, "Movie", [["d", "movie"]], now - 100)
    old_quiz = sign_event(member_key, 31922, "Quiz draft", [["d", "quiz"]], now - 200)
    store.add_event(quiz)
    store.add_event(movie)
    store.add_event(delete(member_key, quiz["id"]))
    assert not store.add_event(old_quiz)
    assert store.has_event(movie["id"])


def freeze_time(monkeypatch, client, fn):
    monkeypatch.setattr(time, "time", fn)
    monkeypatch.setattr(client.app.state.relay, "now", fn)
    monkeypatch.setattr(client.app.state.store, "now", fn)


def test_supported_nips_includes_40(client):
    response = client.get("/", headers={"Accept": "application/nostr+json"})
    assert 40 in response.json()["supported_nips"]


def test_expired_event_is_refused_on_arrival(client, member_key, store, monkeypatch):
    freeze_time(monkeypatch, client, lambda: 2000)
    event = sign_event(member_key, 1, "old notice", [["expiration", "2000"]], created_at=1900)
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", event)
        ok = receive(ws)
        assert ok[:3] == ["OK", event["id"], False]
        assert ok[3].startswith("invalid:")
    assert not store.has_event(event["id"])


def test_event_stops_being_returned_after_it_expires(client, member_key, monkeypatch):
    current = 2000
    freeze_time(monkeypatch, client, lambda: current)
    event = sign_event(member_key, 1, "mess closes at 9", [["expiration", "2010"]], created_at=2000)

    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", event)
        assert receive(ws) == ["OK", event["id"], True, ""]

        send(ws, "REQ", "feed", {})
        assert receive(ws) == ["EVENT", "feed", event]
        assert receive(ws) == ["EOSE", "feed"]

        current = 2010
        send(ws, "REQ", "feed-after", {})
        assert receive(ws) == ["EOSE", "feed-after"]


@pytest.mark.parametrize(
    "tag",
    [
        ["expiration", "soon"],
        ["expiration"],
        ["expiration", "-10"],
        ["expiration", "9" * 5000],
    ],
)
def test_invalid_or_past_expiration_tags_are_refused_without_crashing(
    client, member_key, monkeypatch, tag
):
    freeze_time(monkeypatch, client, lambda: 2000)
    bad = sign_event(member_key, 1, "odd", [tag], created_at=2000)
    good = sign_event(member_key, 1, "still works", created_at=2000)
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", bad)
        ok = receive(ws)
        assert ok[:3] == ["OK", bad["id"], False]
        assert ok[3].startswith("invalid:")

        # The connection stays alive for the next message.
        send(ws, "EVENT", good)
        assert receive(ws) == ["OK", good["id"], True, ""]


def test_huge_expiration_timestamp_is_accepted(client, member_key, monkeypatch):
    freeze_time(monkeypatch, client, lambda: 2000)
    event = sign_event(
        member_key,
        1,
        "far future",
        [["expiration", "99999999999999999999"]],
        created_at=2000,
    )
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", event)
        assert receive(ws) == ["OK", event["id"], True, ""]
        send(ws, "REQ", "feed", {})
        assert receive(ws) == ["EVENT", "feed", event]
        assert receive(ws) == ["EOSE", "feed"]


def test_failed_event_save_answers_with_ok_false_and_no_details(
    client, member_key, store, monkeypatch, caplog
):
    import sqlite3

    def fail_add(_event):
        raise sqlite3.OperationalError("database is locked: /tmp/secret.db")

    monkeypatch.setattr(store, "add_event", fail_add)
    event = sign_event(member_key, 1, "quiz at 6")
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", event)
        ok = receive(ws)
        assert ok[:3] == ["OK", event["id"], False]
        assert ok[3].startswith("error: ")
        assert "database is locked" not in ok[3]
        assert "/tmp/secret.db" not in ok[3]
    assert "database is locked" in caplog.text


def test_failed_req_answers_with_closed_and_keeps_other_subscriptions(
    client, member_key, store, monkeypatch, caplog
):
    import sqlite3

    post = sign_event(member_key, 1, "live post", created_at=1)
    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "ok-sub", {})
        assert receive(ws) == ["EOSE", "ok-sub"]

        def fail_snapshot(_filters, _max_limit):
            raise sqlite3.OperationalError("disk I/O error: /var/db")

        monkeypatch.setattr(store, "snapshot", fail_snapshot)
        send(ws, "REQ", "broken-sub", {})
        closed = receive(ws)
        assert closed[:2] == ["CLOSED", "broken-sub"]
        assert closed[2].startswith("error: ")
        assert "disk I/O error" not in closed[2]
        assert "/var/db" not in closed[2]

        # The existing subscription still receives new events.
        send(ws, "EVENT", post)
        assert receive(ws) == ["OK", post["id"], True, ""]
        assert receive(ws) == ["EVENT", "ok-sub", post]
    assert "disk I/O error" in caplog.text


def test_failure_after_event_saved_still_answers_ok_true_once(
    client, member_key, store, monkeypatch, caplog
):
    def fail_wake():
        raise RuntimeError("wake failed")

    monkeypatch.setattr(client.app.state.relay, "wake", fail_wake)
    event = sign_event(member_key, 1, "saved before wake failed")
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", event)
        assert receive(ws) == ["OK", event["id"], True, ""]
        # Confirm no second OK or NOTICE was queued after the OK true.
        send(ws, "REQ", "check", {"ids": [event["id"]]})
        assert receive(ws) == ["EVENT", "check", event]
        assert receive(ws) == ["EOSE", "check"]
    assert store.has_event(event["id"])
    assert "wake failed" in caplog.text


def test_nip50_search_finds_exact_near_hindi_and_rejects_fake(client, member_key, store):
    maths = sign_event(
        member_key,
        1,
        "The mid-sem schedule is unchanged. Please ignore the screenshot going "
        "around that says it was postponed: it did not come from this office.",
        created_at=1000,
    )
    quiz = sign_event(
        member_key,
        1,
        "General quiz this Friday, 6 pm, LHC. Teams of two, no registration.",
        created_at=1100,
    )
    hindi = sign_event(
        member_key,
        1,
        "मिड-सेम परीक्षा स्थगित नहीं हुई है। कृपया अफवाहों पर ध्यान न दें।",
        created_at=1200,
    )
    for event in (maths, quiz, hindi):
        store.add_event(event)

    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "exact", {"kinds": [1], "search": quiz["content"]})
        assert receive(ws) == ["EVENT", "exact", quiz]
        assert receive(ws) == ["EOSE", "exact"]

        send(
            ws,
            "REQ",
            "forward",
            {"kinds": [1], "search": "Fwd:  General quiz this Saturday, 6 pm, LHC."},
        )
        assert receive(ws) == ["EVENT", "forward", quiz]
        assert receive(ws) == ["EOSE", "forward"]

        send(ws, "REQ", "short", {"kinds": [1], "search": "Friday is a holiday"})
        assert receive(ws) == ["EOSE", "short"]
        send(ws, "REQ", "hindi", {"kinds": [1], "search": "मिड-सेम परीक्षा सोमवार को रद्द"})
        assert receive(ws) == ["EVENT", "hindi", hindi]
        assert receive(ws) == ["EOSE", "hindi"]

        for sub_id, query in (
            ("fake", "All classes cancelled tomorrow due to heavy rain"),
            ("empty", "the and of"),
            ("punctuation", "???"),
        ):
            send(ws, "REQ", sub_id, {"kinds": [1], "search": query})
            assert receive(ws) == ["EOSE", sub_id]


def test_nip50_search_ranks_before_limit(client, member_key, store):
    best = sign_event(
        member_key, 1, "Maths mid-sem postponed to Monday according to the notice.", created_at=1000
    )
    partial = sign_event(
        member_key,
        1,
        "The mid-sem schedule is unchanged and it was not postponed.",
        created_at=5000,
    )
    store.add_event(best)
    store.add_event(partial)

    with client.websocket_connect("/") as ws:
        send(
            ws,
            "REQ",
            "top",
            {"kinds": [1], "search": "Maths mid-sem postponed to Monday", "limit": 1},
        )
        assert receive(ws) == ["EVENT", "top", best]
        assert receive(ws) == ["EOSE", "top"]


def test_nip50_search_stems_query_terms_once(client, member_key, store):
    post = sign_event(member_key, 1, "The decisiveness of the notice matters.", created_at=2000)
    store.add_event(post)
    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "stemmed", {"kinds": [1], "search": "decisiveness"})
        assert receive(ws) == ["EVENT", "stemmed", post]
        assert receive(ws) == ["EOSE", "stemmed"]


def test_nip50_search_index_tracks_replacements_deletions_and_hidden_posts(
    client, member_key, store
):
    old = sign_event(member_key, 30023, "old alpha notice", [["d", "n"]], created_at=100)
    new = sign_event(member_key, 30023, "new beta notice", [["d", "n"]], created_at=200)
    store.add_event(old)
    store.add_event(new)
    astro = sign_event(member_key, 1, "Astronomy session on the roof at 9 pm.", created_at=2000)
    store.add_event(astro)

    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "old", {"kinds": [30023], "search": "alpha"})
        assert receive(ws) == ["EOSE", "old"]
        send(ws, "REQ", "new", {"kinds": [30023], "search": "beta"})
        assert receive(ws) == ["EVENT", "new", new]
        assert receive(ws) == ["EOSE", "new"]

        assert store.set_hidden(astro["id"], True)
        send(ws, "REQ", "hidden", {"kinds": [1], "search": "astronomy roof"})
        assert receive(ws) == ["EOSE", "hidden"]
        assert store.set_hidden(astro["id"], False)
        send(ws, "REQ", "visible", {"kinds": [1], "search": "astronomy roof"})
        assert receive(ws) == ["EVENT", "visible", astro]
        assert receive(ws) == ["EOSE", "visible"]

        with store.db:
            store.db.execute("DELETE FROM events WHERE id = ?", (astro["id"],))
        send(ws, "REQ", "deleted", {"kinds": [1], "search": "astronomy roof"})
        assert receive(ws) == ["EOSE", "deleted"]


def test_a_slow_search_is_stopped_and_the_connection_still_works(
    client, member_key, store, monkeypatch
):
    post = sign_event(member_key, 1, "quiz at 6")
    store.add_event(post)
    monkeypatch.setattr(store_module, "SEARCH_TIMEOUT_SECONDS", 0)
    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "slow", {"search": "quiz"})
        assert receive(ws)[:2] == ["CLOSED", "slow"]
        send(ws, "REQ", "plain", {})
        assert receive(ws) == ["EVENT", "plain", post]


def test_one_req_can_hold_two_searches(client):
    search = {"search": "quiz"}
    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "two", search, search)
        assert receive(ws) == ["EOSE", "two"]
        send(ws, "REQ", "three", search, search, search)
        assert receive(ws)[:2] == ["CLOSED", "three"]
        send(ws, "COUNT", "count", search, search, search)
        assert receive(ws)[:2] == ["CLOSED", "count"]
