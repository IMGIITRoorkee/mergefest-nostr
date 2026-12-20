"""Rate limits on posting, and limits on subscriptions and filters (#10)."""

import json

import pytest

from chaupal.config import Settings
from chaupal.events import public_key, sign_event
from chaupal.store import Store

LIMIT = 3


def send(ws, *message):
    ws.send_text(json.dumps(list(message)))


def receive(ws):
    return json.loads(ws.receive_text())


class FakeClock:
    """A clock the test moves by hand, so nothing waits a real minute."""

    def __init__(self):
        self.now = 1_000_000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def clock(app, settings):
    settings.max_events_per_minute = LIMIT
    fake = FakeClock()
    app.state.relay.clock = fake
    return fake


def post(ws, secret, text="hi"):
    """Post a new note and return the OK's accepted flag and message."""
    send(ws, "EVENT", sign_event(secret, 1, text))
    reply = receive(ws)
    assert reply[0] == "OK"
    return reply[2], reply[3]


def member(store, new_key, handle):
    secret = new_key()
    store.add_member(public_key(secret), handle)
    return secret


def test_a_key_over_the_limit_is_refused_until_the_minute_has_passed(client, clock, member_key):
    with client.websocket_connect("/") as ws:
        for i in range(LIMIT):
            assert post(ws, member_key, f"post {i}") == (True, "")
        # One key on one connection reaches both limits at once; the connection is checked first.
        assert post(ws, member_key, "one too many") == (
            False,
            f"rate-limited: at most {LIMIT} events a minute from one connection",
        )

        clock.now += 59
        assert post(ws, member_key)[0] is False
        clock.now += 1
        assert post(ws, member_key, "a minute later") == (True, "")


def test_the_minute_slides_instead_of_starting_over(client, clock, member_key):
    with client.websocket_connect("/") as ws:
        assert post(ws, member_key, "at 0s")[0] is True
        clock.now += 30
        assert post(ws, member_key, "at 30s a")[0] is True
        assert post(ws, member_key, "at 30s b")[0] is True

        # At 60s only the first post has dropped out of the last minute.
        clock.now += 30
        assert post(ws, member_key, "at 60s a")[0] is True
        assert post(ws, member_key, "at 60s b")[0] is False
        clock.now += 30
        assert post(ws, member_key, "at 90s")[0] is True


def test_the_key_limit_counts_every_connection(client, clock, member_key):
    sockets = [client.websocket_connect("/") for _ in range(LIMIT + 1)]
    opened = [socket.__enter__() for socket in sockets]
    try:
        for i, ws in enumerate(opened[:LIMIT]):
            assert post(ws, member_key, f"from connection {i}")[0] is True
        assert post(opened[LIMIT], member_key)[1] == (
            f"rate-limited: at most {LIMIT} events a minute from one key"
        )
    finally:
        for socket in sockets:
            socket.__exit__(None, None, None)


def test_many_keys_on_one_connection_are_limited_too(client, clock, store, new_key):
    keys = [member(store, new_key, f"student{i}") for i in range(LIMIT + 1)]
    with client.websocket_connect("/") as ws:
        for key in keys[:LIMIT]:
            assert post(ws, key)[0] is True
        assert post(ws, keys[LIMIT]) == (
            False,
            f"rate-limited: at most {LIMIT} events a minute from one connection",
        )

    # The refused post didn't count against that key, so it can still post elsewhere.
    with client.websocket_connect("/") as other:
        assert post(other, keys[LIMIT])[0] is True


def test_invalid_and_refused_posts_dont_count(client, clock, member_key, new_key):
    stranger = new_key()
    with client.websocket_connect("/") as ws:
        for _ in range(LIMIT + 1):
            accepted, message = post(ws, stranger)
            assert message.startswith("restricted:")
        for i in range(LIMIT):
            assert post(ws, member_key, f"post {i}")[0] is True


def test_resent_events_dont_count(client, clock, member_key):
    """A bridge that restarts resends posts the relay already saved (#95)."""
    saved = [sign_event(member_key, 1, f"post {i}") for i in range(LIMIT)]
    with client.websocket_connect("/") as ws:
        for event in saved:
            send(ws, "EVENT", event)
            assert receive(ws) == ["OK", event["id"], True, ""]

    clock.now += 60
    with client.websocket_connect("/") as ws:
        # Many more resends than the limit: each is told it's a duplicate, none refused.
        for event in saved * 3:
            send(ws, "EVENT", event)
            assert receive(ws) == ["OK", event["id"], True, "duplicate: already have this event"]
        # And the key's minute is still unused, so new posts go through.
        for i in range(LIMIT):
            assert post(ws, member_key, f"new {i}") == (True, "")
        assert post(ws, member_key, "one too many")[0] is False


def test_processes_share_the_key_count(settings):
    # Two stores on one database are what two processes see.
    first, second = Store(settings.db_path), Store(settings.db_path)
    try:
        assert first.take_post_slot("a" * 64, 100.0, 2)
        assert second.take_post_slot("a" * 64, 100.0, 2)
        assert not first.take_post_slot("a" * 64, 100.0, 2)
        assert not second.take_post_slot("a" * 64, 159.9, 2)
        assert second.take_post_slot("b" * 64, 100.0, 2)
        assert first.take_post_slot("a" * 64, 160.0, 2)
    finally:
        first.close()
        second.close()


def open_subscription(ws, sub_id, *filters):
    send(ws, "REQ", sub_id, *(filters or ({"kinds": [1]},)))
    return receive(ws)


def test_too_many_subscriptions_are_refused(client, settings):
    with client.websocket_connect("/") as ws:
        for i in range(settings.max_subscriptions):
            assert open_subscription(ws, f"sub{i}") == ["EOSE", f"sub{i}"]
        assert open_subscription(ws, "one more") == [
            "CLOSED",
            "one more",
            f"error: at most {settings.max_subscriptions} open subscriptions; CLOSE one first",
        ]

        # Replacing an open one still works, and closing one makes room.
        assert open_subscription(ws, "sub0", {"kinds": [7]}) == ["EOSE", "sub0"]
        send(ws, "CLOSE", "sub1")
        assert open_subscription(ws, "one more") == ["EOSE", "one more"]


def test_a_refused_subscription_isnt_counted(client, settings):
    with client.websocket_connect("/") as ws:
        for i in range(settings.max_subscriptions + 5):
            open_subscription(ws, f"sub{i}")
        # Only the first max_subscriptions are open, so one CLOSE makes room for one more.
        send(ws, "CLOSE", "sub0")
        assert open_subscription(ws, "new") == ["EOSE", "new"]
        assert open_subscription(ws, "newer")[0] == "CLOSED"


def test_too_many_filters_are_refused(client, settings):
    most = [{"kinds": [i]} for i in range(settings.max_filters)]
    with client.websocket_connect("/") as ws:
        assert open_subscription(ws, "ok", *most) == ["EOSE", "ok"]
        assert open_subscription(ws, "ok", *most, {"kinds": [99]}) == [
            "CLOSED",
            "ok",
            f"error: at most {settings.max_filters} filters in one REQ",
        ]


def test_a_refused_replacement_closes_the_old_subscription(client, settings, member_key):
    too_many = [{"kinds": [1]}] * (settings.max_filters + 1)
    with client.websocket_connect("/") as reader, client.websocket_connect("/") as writer:
        assert open_subscription(reader, "a") == ["EOSE", "a"]
        assert open_subscription(reader, "a", *too_many)[0] == "CLOSED"

        post(writer, member_key, "anyone there?")
        # If the old "a" were still open, the event would arrive before this EOSE.
        assert open_subscription(reader, "check", {"kinds": [99]}) == ["EOSE", "check"]


def test_relay_info_publishes_the_subscription_limit(client, settings):
    response = client.get("/", headers={"Accept": "application/nostr+json"})
    assert response.json()["limitation"]["max_subscriptions"] == settings.max_subscriptions


def test_limits_come_from_the_environment(monkeypatch):
    defaults = Settings.from_env()
    assert (defaults.max_events_per_minute, defaults.max_subscriptions, defaults.max_filters) == (
        30,
        20,
        10,
    )
    monkeypatch.setenv("CHAUPAL_MAX_EVENTS_PER_MINUTE", "5")
    monkeypatch.setenv("CHAUPAL_MAX_SUBSCRIPTIONS", "3")
    monkeypatch.setenv("CHAUPAL_MAX_FILTERS", "2")
    settings = Settings.from_env()
    assert (settings.max_events_per_minute, settings.max_subscriptions, settings.max_filters) == (
        5,
        3,
        2,
    )
    monkeypatch.setenv("CHAUPAL_MAX_EVENTS_PER_MINUTE", "0")
    with pytest.raises(SystemExit):
        Settings.from_env()
