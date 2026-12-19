import json
import time

import pytest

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


def test_relay_rejects_impostor_profile_name_and_allows_official(app, store, member_key):
    import json

    from coincurve import PrivateKey
    from fastapi.testclient import TestClient

    dept_key = PrivateKey()
    dept_pubkey = dept_key.public_key.format(compressed=True)[1:].hex()
    store.add_member(dept_pubkey, "mathsdept", role="department")

    with TestClient(app).websocket_connect("/") as ws:
        # Official account can set its own profile name
        official_profile = sign_event(
            dept_key.to_hex(), 0, json.dumps({"name": "Department of Mathematics"})
        )
        send(ws, "EVENT", official_profile)
        assert receive(ws) == ["OK", official_profile["id"], True, ""]

        # Official account can also update its own name
        official_update = sign_event(
            dept_key.to_hex(),
            0,
            json.dumps({"name": "Department of Mathematics"}),
            created_at=official_profile["created_at"] + 1,
        )
        send(ws, "EVENT", official_update)
        assert receive(ws) == ["OK", official_update["id"], True, ""]

        # Student cannot copy the name, handle, Cyrillic lookalike, or add a fake tick
        for bad_name in (
            "Department of Mathematics",
            "mathsdept",
            "Dep\u0430rtment of M\u0430thematics",
            "Dev \u2713",
        ):
            impostor = sign_event(member_key, 0, json.dumps({"name": bad_name}))
            send(ws, "EVENT", impostor)
            reply = receive(ws)
            assert reply[0] == "OK"
            assert reply[1] == impostor["id"]
            assert reply[2] is False
            assert isinstance(reply[3], str) and len(reply[3]) > 0

        # Student can use an ordinary name
        good = sign_event(member_key, 0, json.dumps({"name": "Maths Lover"}))
        send(ws, "EVENT", good)
        assert receive(ws) == ["OK", good["id"], True, ""]


def test_relay_handles_malformed_profile_without_error(app, member_key):
    import json

    from fastapi.testclient import TestClient

    with TestClient(app).websocket_connect("/") as ws:
        # Invalid JSON content
        bad_json = sign_event(member_key, 0, "{not valid json", created_at=10)
        send(ws, "EVENT", bad_json)
        assert receive(ws)[:3] == ["OK", bad_json["id"], True]

        # Non-string name field
        non_string = sign_event(member_key, 0, json.dumps({"name": 12345}), created_at=11)
        send(ws, "EVENT", non_string)
        assert receive(ws)[:3] == ["OK", non_string["id"], True]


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
