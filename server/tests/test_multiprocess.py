"""The relay running as several real processes that share one database.

These start uvicorn in subprocesses, so they take a few seconds. Skip them with
`pytest -m "not multiprocess"`.
"""

import base64
import json
import os
import secrets
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from contextlib import ExitStack
from pathlib import Path

import pytest
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

from chaupal.events import public_key, sign_event
from chaupal.migrations import migrate
from chaupal.store import Store

pytestmark = pytest.mark.multiprocess

SERVER = Path(__file__).resolve().parent.parent


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Relays:
    """Starts relay processes on one database and stops them at the end of the test."""

    def __init__(self, tmp_path: Path):
        self.tmp_path = tmp_path
        self.db = str(tmp_path / "relay.db")
        self.processes: list[subprocess.Popen] = []
        self.sockets = ExitStack()
        self.admin = secrets.token_hex(32)

    def connect(self, port: int):
        return self.sockets.enter_context(connect(f"ws://127.0.0.1:{port}"))

    def start(self, workers: int = 1) -> tuple[int, subprocess.Popen]:
        port = free_port()
        log = open(self.tmp_path / f"relay-{port}.log", "w")  # noqa: SIM115
        command = [sys.executable, "-m", "uvicorn", "chaupal.app:create_app", "--factory"]
        command += ["--port", str(port), "--workers", str(workers), "--log-level", "warning"]
        process = subprocess.Popen(
            command,
            cwd=SERVER,
            env={
                **os.environ,
                "CHAUPAL_DB": self.db,
                "CHAUPAL_ADMINS": public_key(self.admin),
                # These tests post bursts on purpose; the rate limit has its own tests.
                "CHAUPAL_MAX_EVENTS_PER_MINUTE": "1000000",
            },
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        self.processes.append(process)
        return port, process

    def wait_ready(self, port: int) -> None:
        deadline = time.monotonic() + 20
        while True:
            try:
                with connect(f"ws://127.0.0.1:{port}", open_timeout=1):
                    return
            except OSError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.1)

    def stop(self) -> None:
        self.sockets.close()
        for process in self.processes:
            if process.poll() is None:
                process.terminate()
        for process in self.processes:
            try:
                process.wait(10)
            except subprocess.TimeoutExpired:
                process.kill()


@pytest.fixture
def relays(tmp_path):
    relays = Relays(tmp_path)
    migrate(relays.db)
    yield relays
    relays.stop()


@pytest.fixture
def member(relays):
    """A member's secret key, added before any relay process starts."""
    secret = secrets.token_hex(32)
    store = Store(relays.db)
    store.add_member(public_key(secret), "meera")
    store.close()
    return secret


def send(ws, *message) -> None:
    ws.send(json.dumps(list(message)))


def receive(ws, timeout: float = 5) -> list:
    return json.loads(ws.recv(timeout=timeout))


def subscribe(relays: Relays, port: int, sub_id: str = "all") -> tuple:
    """Open a subscription to kind 1. Returns the connection and the ids of stored events."""
    ws = relays.connect(port)
    send(ws, "REQ", sub_id, {"kinds": [1]})
    stored = []
    while (message := receive(ws))[0] == "EVENT":
        stored.append(message[2]["id"])
    assert message == ["EOSE", sub_id]
    return ws, stored


def publish(ws, event: dict) -> bool:
    """Send an event and return whether the relay answered OK true."""
    try:
        send(ws, "EVENT", event)
        while (message := receive(ws))[0] != "OK":
            pass
    except (ConnectionClosed, OSError, TimeoutError):
        return False
    return message[1] == event["id"] and message[2] is True


def collect(ws, want: set[str], timeout: float = 10, settle: float = 0.5) -> list[str]:
    """Receive live event ids until all of `want` arrived, then a little longer for repeats."""
    got: list[str] = []
    deadline = time.monotonic() + timeout
    while not want <= set(got) and time.monotonic() < deadline:
        try:
            message = receive(ws, timeout=max(0.01, deadline - time.monotonic()))
        except TimeoutError:
            break
        if message[0] == "EVENT":
            got.append(message[2]["id"])
    settle_until = time.monotonic() + settle
    while time.monotonic() < settle_until:
        try:
            message = receive(ws, timeout=settle_until - time.monotonic())
        except TimeoutError:
            break
        if message[0] == "EVENT":
            got.append(message[2]["id"])
    return got


def posts(secret: str, count: int, label: str = "post") -> list[dict]:
    return [sign_event(secret, 1, f"{label} {i}") for i in range(count)]


def start_four(relays) -> list[tuple[int, subprocess.Popen]]:
    started = [relays.start() for _ in range(4)]
    for port, _ in started:
        relays.wait_ready(port)
    return started


def test_four_processes_deliver_every_event_exactly_once(relays, member):
    started = start_four(relays)
    subscribers = [subscribe(relays, port)[0] for port, _ in started]
    publishers = [relays.connect(port) for port, _ in started]

    events = posts(member, 200)
    for i, event in enumerate(events):
        assert publish(publishers[i % 4], event)

    want = {event["id"] for event in events}
    for ws in subscribers:
        got = collect(ws, want)
        assert len(got) == len(set(got)), "an event arrived twice"
        assert set(got) == want


def test_killing_a_process_mid_burst_loses_nothing_that_was_accepted(relays, member):
    started = start_four(relays)
    survivors = [subscribe(relays, port)[0] for port, _ in started[:3]]
    publishers = [relays.connect(port) for port, _ in started]
    _, victim = started[3]

    events = posts(member, 200)
    accepted = set()
    for i, event in enumerate(events):
        if i == 100:
            victim.kill()
        if publish(publishers[i % 4], event):
            accepted.add(event["id"])
    assert len(accepted) >= 150  # the three survivors took their share

    sent = {event["id"] for event in events}
    for ws in survivors:
        got = collect(ws, accepted)
        assert len(got) == len(set(got)), "an event arrived twice"
        assert accepted <= set(got), "an event that got OK true never arrived"
        assert set(got) <= sent


def test_subscriptions_opened_during_a_burst_get_each_event_once(relays, member):
    (writer_port, _), (reader_port, _) = start_four(relays)[:2]
    events = posts(member, 300)
    publisher = relays.connect(writer_port)

    def post_all():
        for event in events:
            assert publish(publisher, event)

    thread = threading.Thread(target=post_all)
    thread.start()
    # Open subscriptions while events are still being saved, so some land between a
    # subscription's stored results and its EOSE.
    subscriptions = []
    for i in range(15):
        subscriptions.append(subscribe(relays, reader_port, f"sub{i}"))
        time.sleep(0.02)
    thread.join()

    want = {event["id"] for event in events}
    for ws, stored in subscriptions:
        live = collect(ws, want - set(stored))
        got = stored + live
        assert len(got) == len(set(got)), "an event came both stored and live, or twice live"
        assert set(got) == want


def test_uvicorn_workers_share_events(relays, member):
    port, _ = relays.start(workers=4)
    relays.wait_ready(port)
    # The operating system spreads these connections over the workers.
    subscribers = [subscribe(relays, port)[0] for _ in range(8)]
    publishers = [relays.connect(port) for _ in range(4)]

    events = posts(member, 40)
    for i, event in enumerate(events):
        assert publish(publishers[i % 4], event)

    want = {event["id"] for event in events}
    for ws in subscribers:
        got = collect(ws, want)
        assert len(got) == len(set(got))
        assert set(got) == want


def test_a_member_added_through_one_process_can_post_through_another(relays, member):
    (first, _), (second, _) = start_four(relays)[:2]
    # Adding a member writes to the shared database, like POST /api/join on process one.
    secret = secrets.token_hex(32)
    store = Store(relays.db)
    store.add_member(public_key(secret), "arjun")
    store.close()

    reader, _ = subscribe(relays, first)
    writer = relays.connect(second)
    event = sign_event(secret, 1, "joined a moment ago")
    assert publish(writer, event)
    assert collect(reader, {event["id"]}) == [event["id"]]


def admin_post(relays: Relays, port: int, path: str) -> int:
    """POST to an admin endpoint, signed as the admin (NIP-98). Returns the status code."""
    url = f"http://127.0.0.1:{port}{path}"
    signed = sign_event(relays.admin, 27235, "", [["u", url], ["method", "POST"]])
    header = "Nostr " + base64.b64encode(json.dumps(signed).encode()).decode()
    request = urllib.request.Request(url, method="POST", headers={"Authorization": header})
    with urllib.request.urlopen(request, timeout=5) as response:
        return response.status


def test_ban_revokes_an_authenticated_socket_on_another_process(relays, member, monkeypatch):
    url = "wss://campus.example"
    monkeypatch.setenv("CHAUPAL_PUBLIC_URL", url)
    author = secrets.token_hex(32)
    store = Store(relays.db)
    store.add_member(public_key(author), "resident")
    store.close()
    a, _ = relays.start()
    b, _ = relays.start()
    relays.wait_ready(a)
    relays.wait_ready(b)
    reader = relays.connect(a)
    poster = relays.connect(b)
    assert receive(poster)[0] == "AUTH"
    kind, challenge = receive(reader)
    assert kind == "AUTH"
    proof = sign_event(member, 22242, "", [["challenge", challenge], ["relay", url]])
    send(reader, "AUTH", proof)
    assert receive(reader)[:3] == ["OK", proof["id"], True]
    send(reader, "REQ", "feed", {"kinds": [1]})
    assert receive(reader) == ["EOSE", "feed"]

    tags = [["members-only", "1"]]
    first = sign_event(author, 1, "before", tags)
    assert publish(poster, first)
    assert receive(reader) == ["EVENT", "feed", first]
    assert admin_post(relays, b, f"/api/admin/bans/{public_key(member)}") == 200
    assert publish(poster, sign_event(author, 1, "after", tags))
    public = sign_event(author, 1, "public")
    assert publish(poster, public)
    assert receive(reader) == ["EVENT", "feed", public]
    send(reader, "COUNT", "n", {"kinds": [1]})
    assert receive(reader) == ["COUNT", "n", {"count": 1}]


def test_hiding_a_post_reaches_feeds_on_every_process(relays, member):
    (a, _), (b, _), (c, _), _ = start_four(relays)
    poster = relays.connect(a)
    post = sign_event(member, 1, "to be hidden")
    assert publish(poster, post)

    feed = relays.connect(b)
    send(feed, "REQ", "chaupal-feed:1", {"kinds": [1]})
    version = receive(feed)
    assert version[0] == "VISIBILITY"
    while receive(feed)[0] != "EOSE":
        pass

    assert admin_post(relays, a, f"/api/admin/posts/{post['id']}/hide") == 200
    changed = receive(feed)
    assert changed[:2] == ["VISIBILITY", "chaupal-feed:1"]
    assert changed[2] != version[2]

    # A feed opened afterwards, on yet another process, starts with the new version.
    late = relays.connect(c)
    send(late, "REQ", "chaupal-feed:2", {"kinds": [1]})
    assert receive(late) == ["VISIBILITY", "chaupal-feed:2", changed[2]]


def test_reports_are_never_sent_by_any_process(relays, member):
    (a, _), (b, _) = start_four(relays)[:2]
    watcher, _ = subscribe(relays, b)
    send(watcher, "REQ", "reports", {"kinds": [1984]})
    assert receive(watcher) == ["EOSE", "reports"]
    post = sign_event(member, 1, "a post")
    report = sign_event(member, 1984, "", [["e", post["id"], "spam"]])
    poster = relays.connect(a)
    assert publish(poster, post)
    assert publish(poster, report)
    # The post arrives, and then nothing else does.
    assert collect(watcher, {post["id"]}, settle=1) == [post["id"]]


def test_many_processes_can_start_together_on_a_new_database(relays):
    started = [relays.start() for _ in range(6)]
    for port, process in started:
        relays.wait_ready(port)
        assert process.poll() is None
    assert Store(relays.db).db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"


def test_count_on_another_process_sees_committed_events(relays, member):
    a, _ = relays.start()
    b, _ = relays.start()
    relays.wait_ready(a)
    relays.wait_ready(b)
    poster, reader = relays.connect(a), relays.connect(b)
    send(reader, "COUNT", "q", {"#t": ["quiz"]})
    assert receive(reader) == ["COUNT", "q", {"count": 0}]
    assert publish(poster, sign_event(member, 1, "quiz", [["t", "quiz"]]))
    send(reader, "COUNT", "q", {"#t": ["quiz"]}, {"kinds": [1]})
    assert receive(reader) == ["COUNT", "q", {"count": 1}]
