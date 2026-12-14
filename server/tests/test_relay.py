import json

from chaupal.config import Settings
from chaupal.events import public_key, sign_event


def send(ws, *message):
    ws.send_text(json.dumps(list(message)))


def receive(ws):
    return json.loads(ws.receive_text())


def post(ws, secret, content):
    """Post a note and return what the relay said about it: [accepted, message]."""
    event = sign_event(secret, 1, content)
    send(ws, "EVENT", event)
    ok = receive(ws)
    assert ok[:2] == ["OK", event["id"]]
    return ok[2:]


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


KEY_LIMITED = [False, "rate-limited: too many events from this key"]
CONNECTION_LIMITED = [False, "rate-limited: too many events from this connection"]


def test_key_rate_limit_follows_the_key_across_connections(client, clock, member_key):
    with client.websocket_connect("/") as first, client.websocket_connect("/") as second:
        for i in range(15):
            assert post(first, member_key, f"first {i}") == [True, ""]
        clock.return_value += 30
        for i in range(15):
            assert post(second, member_key, f"second {i}") == [True, ""]
        assert post(first, member_key, "extra") == KEY_LIMITED

        clock.return_value += 29
        assert post(first, member_key, "extra") == KEY_LIMITED

        # A minute after the first 15, there's room for 15 more but not 16.
        clock.return_value += 1
        for i in range(15):
            assert post(first, member_key, f"later {i}") == [True, ""]
        assert post(second, member_key, "extra") == KEY_LIMITED


def test_connection_rate_limit_covers_many_keys(client, clock, store, new_key):
    secrets = [new_key() for _ in range(31)]
    for i, secret in enumerate(secrets):
        store.add_member(public_key(secret), f"member{i}")

    with client.websocket_connect("/") as ws, client.websocket_connect("/") as other:
        for secret in secrets[:30]:
            assert post(ws, secret, "hello") == [True, ""]
        assert post(ws, secrets[30], "hello") == CONNECTION_LIMITED
        assert post(other, secrets[30], "hello") == [True, ""]

        clock.return_value += 60
        assert post(ws, secrets[30], "hello again") == [True, ""]


def test_invalid_events_count_towards_the_connection_only(client, clock, member_key):
    forged = sign_event(member_key, 1, "hello") | {"content": "changed"}
    with client.websocket_connect("/") as ws, client.websocket_connect("/") as other:
        for _ in range(30):
            send(ws, "EVENT", forged)
            assert receive(ws)[3].startswith("invalid:")
        assert post(ws, member_key, "hello") == CONNECTION_LIMITED
        assert post(other, member_key, "hello") == [True, ""]


def test_resending_old_events_does_not_use_up_their_author_limit(client, clock, member_key, store):
    old = sign_event(member_key, 1, "old")
    store.add_event(old)
    with client.websocket_connect("/") as ws, client.websocket_connect("/") as other:
        for _ in range(30):
            send(ws, "EVENT", old)
            assert receive(ws)[3].startswith("duplicate:")
        assert post(other, member_key, "new") == [True, ""]


def test_max_events_per_minute_setting(monkeypatch):
    monkeypatch.setenv("CHAUPAL_MAX_EVENTS_PER_MINUTE", "5")
    assert Settings.from_env().max_events_per_minute == 5


def test_subscription_limit(client):
    with client.websocket_connect("/") as ws:
        for i in range(20):
            send(ws, "REQ", f"sub {i}", {})
            assert receive(ws) == ["EOSE", f"sub {i}"]
        send(ws, "REQ", "extra", {})
        assert receive(ws) == ["CLOSED", "extra", "error: at most 20 open subscriptions"]

        # Replacing an open subscription still works, and closing one makes room.
        send(ws, "REQ", "sub 0", {"kinds": [1]})
        assert receive(ws) == ["EOSE", "sub 0"]
        send(ws, "CLOSE", "sub 0")
        send(ws, "REQ", "extra", {})
        assert receive(ws) == ["EOSE", "extra"]


def test_filter_limit(client):
    with client.websocket_connect("/") as ws:
        send(ws, "REQ", "feed", *[{}] * 10)
        assert receive(ws) == ["EOSE", "feed"]
        send(ws, "REQ", "big", *[{}] * 11)
        assert receive(ws) == ["CLOSED", "big", "error: at most 10 filters per subscription"]
