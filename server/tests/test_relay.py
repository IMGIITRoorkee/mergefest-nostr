import json

from chaupal.events import sign_event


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


def test_nip50_search_finds_exact_near_and_hindi_not_fake_or_empty(client, member_key, store):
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
        # Exact copy
        send(ws, "REQ", "s1", {"kinds": [1], "search": quiz["content"]})
        assert receive(ws) == ["EVENT", "s1", quiz]
        assert receive(ws) == ["EOSE", "s1"]

        # Forwarded prefix + extra spaces + a few changed words
        send(
            ws,
            "REQ",
            "s2",
            {"kinds": [1], "search": "Fwd:  General  quiz  this Saturday, 6 pm, LHC."},
        )
        assert receive(ws) == ["EVENT", "s2", quiz]
        assert receive(ws) == ["EOSE", "s2"]

        # Short query "Friday is a holiday" should not match quiz
        send(ws, "REQ", "s3", {"kinds": [1], "search": "Friday is a holiday"})
        assert receive(ws) == ["EOSE", "s3"]

        # Hindi text search
        send(ws, "REQ", "s4", {"kinds": [1], "search": "मिड-सेम परीक्षा सोमवार को रद्द"})
        assert receive(ws) == ["EVENT", "s4", hindi]
        assert receive(ws) == ["EOSE", "s4"]

        # Made-up text and non-searchable queries must return nothing
        for idx, query in enumerate(
            ("All classes cancelled tomorrow due to heavy rain", "???", "the and of", "")
        ):
            sub_id = f"empty-{idx}"
            send(ws, "REQ", sub_id, {"kinds": [1], "search": query})
            assert receive(ws) == ["EOSE", sub_id]


def test_nip50_search_ranks_best_match_first_before_limit(client, member_key, store):
    older_best = sign_event(
        member_key,
        1,
        "Maths mid-sem postponed to Monday according to the notice.",
        created_at=1000,
    )
    newer_partial = sign_event(
        member_key,
        1,
        "The mid-sem schedule is unchanged and it was not postponed.",
        created_at=5000,
    )
    store.add_event(older_best)
    store.add_event(newer_partial)

    with client.websocket_connect("/") as ws:
        send(
            ws,
            "REQ",
            "ranked",
            {"kinds": [1], "search": "Maths mid-sem postponed to Monday"},
        )
        assert receive(ws) == ["EVENT", "ranked", older_best]
        assert receive(ws) == ["EVENT", "ranked", newer_partial]
        assert receive(ws) == ["EOSE", "ranked"]

        # limit: 1 must return the highest-ranked match, not the newest one.
        send(
            ws,
            "REQ",
            "top1",
            {"kinds": [1], "search": "Maths mid-sem postponed to Monday", "limit": 1},
        )
        assert receive(ws) == ["EVENT", "top1", older_best]
        assert receive(ws) == ["EOSE", "top1"]


def test_nip50_search_syncs_new_deleted_replaced_and_hidden_events(client, member_key, store):
    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "live", {"kinds": [1], "search": "astronomy roof"})
        assert receive(ws) == ["EOSE", "live"]

        astro = sign_event(member_key, 1, "Astronomy session on the roof at 9 pm.", created_at=2000)
        unrelated = sign_event(member_key, 1, "Tomorrow's mess menu has paneer.", created_at=2001)
        send(ws, "EVENT", astro)
        assert receive(ws) == ["OK", astro["id"], True, ""]
        assert receive(ws) == ["EVENT", "live", astro]

        # Unrelated post must not reach open search subscription.
        send(ws, "EVENT", unrelated)
        assert receive(ws) == ["OK", unrelated["id"], True, ""]

        # Hidden posts must stay out of search results, then return when unhidden.
        assert store.set_hidden(astro["id"], True)
        send(ws, "REQ", "hidden-check", {"kinds": [1], "search": "astronomy roof"})
        assert receive(ws) == ["EOSE", "hidden-check"]

        assert store.set_hidden(astro["id"], False)
        send(ws, "REQ", "unhidden-check", {"kinds": [1], "search": "astronomy roof"})
        assert receive(ws) == ["EVENT", "unhidden-check", astro]
        assert receive(ws) == ["EOSE", "unhidden-check"]

        # Replaced event (upsert changes row id and raw) must update FTS index.
        old_rep = sign_event(member_key, 10000, "old alpha notice", created_at=100)
        new_rep = sign_event(member_key, 10000, "new beta notice", created_at=200)
        assert store.add_event(old_rep) is True
        assert store.add_event(new_rep) is True

        send(ws, "REQ", "rep-old", {"kinds": [10000], "search": "alpha"})
        assert receive(ws) == ["EOSE", "rep-old"]
        send(ws, "REQ", "rep-new", {"kinds": [10000], "search": "beta"})
        assert receive(ws) == ["EVENT", "rep-new", new_rep]
        assert receive(ws) == ["EOSE", "rep-new"]

        # Deleted event must be removed from FTS index.
        assert store.delete_event(astro["id"]) is True
        send(ws, "REQ", "after-delete", {"kinds": [1], "search": "astronomy roof"})
        assert receive(ws) == ["EOSE", "after-delete"]
