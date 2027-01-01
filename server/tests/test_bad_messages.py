"""Broken messages get an answer, and never close the connection (#66)."""

import base64
import copy
import json
import logging
import random

import pytest

from chaupal.events import public_key, sign_event

BIG = 10**30
# Half of an emoji. Valid as a JSON escape, but it can't be written as UTF-8.
HALF_EMOJI = "\\ud800"
SAFETY_NET = ["NOTICE", "error: could not handle that message"]


def receive(ws):
    return json.loads(ws.receive_text())


def still_answers(ws, sub_id="ping"):
    """Send a normal REQ and read until its EOSE. Returns everything received on the way."""
    ws.send_text(json.dumps(["REQ", sub_id, {"ids": ["0" * 64]}]))
    seen = []
    while True:
        message = receive(ws)
        if message == ["EOSE", sub_id]:
            return seen
        seen.append(message)


def with_half_emoji(message: list, field: str, value: str = "x") -> str:
    """The message as JSON text, with `value` in it swapped for half an emoji."""
    text = json.dumps(message)
    needle = f'"{field}": "{value}"' if field else f'"{value}"'
    assert needle in text
    return text.replace(needle, needle.replace(value, HALF_EMOJI), 1)


def event_with(secret, **fields):
    """A properly signed event with some fields set to unusual values."""
    base = {"kind": 1, "content": "x", "tags": [], "created_at": None}
    base.update(fields)
    return sign_event(secret, base["kind"], base["content"], base["tags"], base["created_at"])


@pytest.fixture
def ws(client):
    with client.websocket_connect("/") as ws:
        # A subscription that should survive everything below.
        ws.send_text(json.dumps(["REQ", "keep", {"kinds": [1]}]))
        assert receive(ws) == ["EOSE", "keep"]
        yield ws


def check_survives(ws, client, member_key):
    """The connection still answers, and the subscription opened at the start still works."""
    still_answers(ws)
    event = sign_event(member_key, 1, "still here")
    with client.websocket_connect("/") as other:
        other.send_text(json.dumps(["EVENT", event]))
        assert receive(other)[2] is True
    assert receive(ws) == ["EVENT", "keep", event]


@pytest.mark.parametrize(
    "filter_",
    [{"since": BIG}, {"until": BIG}, {"limit": BIG}, {"kinds": [BIG]}, {"kinds": [-BIG]}],
)
def test_req_with_numbers_too_big_for_sqlite(ws, client, member_key, filter_):
    ws.send_text(json.dumps(["REQ", "a", filter_]))
    reply = receive(ws)
    assert reply[:2] == ["CLOSED", "a"]
    assert reply[2].startswith("invalid:")
    check_survives(ws, client, member_key)


@pytest.mark.parametrize("key", ["ids", "authors", "#t"])
def test_req_with_half_an_emoji(ws, client, member_key, key):
    ws.send_text(with_half_emoji(["REQ", "a", {key: ["x"]}], None))
    reply = receive(ws)
    assert reply[:2] == ["CLOSED", "a"]
    check_survives(ws, client, member_key)


def test_req_with_half_an_emoji_as_its_id(ws, client, member_key):
    ws.send_text(with_half_emoji(["REQ", "x", {}], None))
    assert receive(ws)[0] == "NOTICE"
    check_survives(ws, client, member_key)


@pytest.mark.parametrize("created_at", [-BIG, BIG, 2**63, -(2**63) - 1])
def test_event_with_created_at_out_of_range(ws, client, member_key, created_at):
    event = event_with(member_key, created_at=created_at)
    ws.send_text(json.dumps(["EVENT", event]))
    reply = receive(ws)
    assert reply[:3] == ["OK", event["id"], False]
    assert reply[3].startswith("invalid:")
    check_survives(ws, client, member_key)


@pytest.mark.parametrize("field", ["content", None])
def test_event_with_half_an_emoji(ws, client, member_key, field):
    event = event_with(member_key, tags=[["t", "x"]])
    ws.send_text(with_half_emoji(["EVENT", event], field))
    reply = receive(ws)
    assert reply[:3] == ["OK", event["id"], False]
    assert reply[3].startswith("invalid:")
    check_survives(ws, client, member_key)


@pytest.mark.parametrize("text", ["[" * 60000, '{"a":' * 30000])
def test_deeply_nested_message(ws, client, member_key, text):
    ws.send_text(text)
    assert receive(ws)[0] == "NOTICE"
    check_survives(ws, client, member_key)


@pytest.mark.parametrize("sub_id", [["a"], {}, 1, None])
def test_close_with_something_that_isnt_an_id(ws, client, member_key, sub_id):
    ws.send_text(json.dumps(["CLOSE", sub_id]))
    assert receive(ws) == ["NOTICE", "error: subscription id must be a string"]
    check_survives(ws, client, member_key)


def test_long_message_type_is_not_echoed_whole(ws):
    ws.send_text(json.dumps(["X" * 5000]))
    reply = receive(ws)
    assert reply[0] == "NOTICE"
    assert len(reply[1]) < 100


@pytest.mark.parametrize(
    "content",
    [
        "आज शाम छह बजे क्विज़ है",
        "👩🏽‍💻 🇮🇳 👨‍👩‍👧‍👦",
        "",
        "before\x00after",
        "é and ‍",
    ],
)
def test_valid_text_is_still_accepted(client, member_key, content):
    event = sign_event(member_key, 1, content, [["t", content]])
    with client.websocket_connect("/") as ws:
        ws.send_text(json.dumps(["EVENT", event], ensure_ascii=False))
        assert receive(ws) == ["OK", event["id"], True, ""]
        ws.send_text(json.dumps(["REQ", "a", {"ids": [event["id"]], "#t": [content]}]))
        assert receive(ws) == ["EVENT", "a", event]
        assert receive(ws) == ["EOSE", "a"]


def test_largest_and_smallest_numbers_are_still_accepted(client, member_key):
    with client.websocket_connect("/") as ws:
        ws.send_text(json.dumps(["REQ", "a", {"since": 0, "until": 2**63 - 1, "limit": 2**63 - 1}]))
        assert receive(ws) == ["EOSE", "a"]
        event = event_with(member_key, created_at=-(2**63))
        ws.send_text(json.dumps(["EVENT", event]))
        assert receive(ws) == ["OK", event["id"], True, ""]


def test_unexpected_errors_are_logged_and_the_connection_stays_open(
    ws, client, member_key, store, monkeypatch, caplog
):
    def broken_query(*args, **kwargs):
        raise RuntimeError("secret detail about the database")

    with monkeypatch.context() as patch:
        patch.setattr(store, "query", broken_query)
        with caplog.at_level(logging.ERROR, logger="chaupal.relay"):
            ws.send_text(json.dumps(["REQ", "a", {}]))
            reply = receive(ws)

    assert reply[:2] == ["CLOSED", "a"]
    assert reply[2].startswith("error: ")
    assert "secret" not in json.dumps(reply)
    assert "secret detail about the database" in caplog.text
    check_survives(ws, client, member_key)


# --- The HTTP API ---------------------------------------------------------------------------

JOIN_URL = "http://testserver/api/join"


def header(event_json: str) -> str:
    return "Nostr " + base64.b64encode(event_json.encode("utf-8", "surrogatepass")).decode()


def broken_headers(secret, url, method):
    def signed(**fields):
        event = event_with(secret, kind=27235, content="", tags=[["u", url], ["method", method]])
        event.update(fields)
        return event

    yield header(json.dumps(signed(created_at=-BIG)))
    yield header(json.dumps(signed(created_at=BIG)))
    yield header(with_half_emoji(signed(), "content", ""))
    yield header(json.dumps(signed()).replace(f'"{method}"', f'"{HALF_EMOJI}"'))
    yield header("[" * 60000)
    yield "Nostr " + base64.b64encode(b"\xff\xfe[").decode()


def test_join_refuses_broken_signed_events(client, settings, new_key):
    settings.open_join = True
    for value in broken_headers(new_key(), JOIN_URL, "POST"):
        response = client.post("/api/join", headers={"Authorization": value}, json={"handle": "a"})
        assert response.status_code == 401


def test_join_refuses_a_deeply_nested_body(client, settings, new_key):
    settings.open_join = True
    signed = event_with(
        new_key(), kind=27235, content="", tags=[["u", JOIN_URL], ["method", "POST"]]
    )
    response = client.post(
        "/api/join",
        headers={"Authorization": header(json.dumps(signed)), "content-type": "application/json"},
        content=b"[" * 60000,
    )
    assert response.status_code == 400


@pytest.mark.parametrize(
    ("method", "path"),
    [("GET", "/api/admin/reports"), ("POST", "/api/admin/posts/x/hide")],
)
def test_admin_refuses_broken_signed_events(client, settings, new_key, method, path):
    admin = new_key()
    settings.admins = {public_key(admin)}
    for value in broken_headers(admin, "http://testserver" + path, method):
        response = client.request(method, path, headers={"Authorization": value})
        assert response.status_code == 403


# --- Random messages ------------------------------------------------------------------------

ODD_VALUES = [
    None, True, False, 0, -1, 1.5, BIG, -BIG, 2**63, -(2**63) - 1, float("inf"), float("nan"),
    "", "x", "\ud800", "\udfff", "\x00", "👩🏽‍💻", "x" * 300, [], {}, [[]], [["\ud800"]],
    {"a": 1}, ["x"], [BIG], [None],
]  # fmt: skip


def mutate(rng: random.Random, value, depth=0):
    """Return a copy of `value` with one part of it broken."""
    if depth > 4 or not isinstance(value, (list, dict)) or not value or rng.random() < 0.25:
        return copy.deepcopy(rng.choice(ODD_VALUES))
    value = copy.deepcopy(value)
    if isinstance(value, list):
        i = rng.randrange(len(value))
        action = rng.random()
        if action < 0.7:
            value[i] = mutate(rng, value[i], depth + 1)
        elif action < 0.85:
            del value[i]
        else:
            value.append(copy.deepcopy(rng.choice(ODD_VALUES)))
    else:
        key = rng.choice(list(value))
        action = rng.random()
        if action < 0.7:
            value[key] = mutate(rng, value[key], depth + 1)
        elif action < 0.85:
            del value[key]
        else:
            value[rng.choice(["#t", "#é", "ids", "extra", "limit", "since", "kinds"])] = (
                copy.deepcopy(rng.choice(ODD_VALUES))
            )
    return value


def random_message(rng: random.Random, templates: list) -> str:
    roll = rng.random()
    if roll < 0.05:
        # Plain junk text.
        return "".join(chr(rng.randrange(0x20, 0x3000)) for _ in range(rng.randrange(50)))
    if roll < 0.08:
        return rng.choice("[{") * rng.randrange(1, 60000)
    message = mutate(rng, rng.choice(templates))
    text = json.dumps(message)  # ASCII, so half an emoji is sent as a \u escape
    if roll < 0.15:
        # Cut short, so it's no longer valid JSON.
        text = text[: rng.randrange(len(text) + 1)]
    return text


def test_thousands_of_random_broken_messages(client, member_key):
    rng = random.Random(66)
    event = sign_event(member_key, 1, "hello", [["t", "quiz"], ["e", "0" * 64]])
    templates = [
        ["EVENT", event],
        ["REQ", "a", {"kinds": [1], "#t": ["quiz"], "since": 0, "limit": 5}],
        ["REQ", "b", {"ids": [event["id"]]}, {"authors": [event["pubkey"]]}],
        ["CLOSE", "a"],
    ]
    with client.websocket_connect("/") as ws:
        for n in range(5000):
            text = random_message(rng, templates)
            ws.send_text(text)
            replies = still_answers(ws, "ping")
            assert SAFETY_NET not in replies, f"message {n} got past the checks: {text[:200]}"
