"""The relay running as several real processes that share one database.

These start uvicorn in subprocesses, so they take a few seconds. Skip them with
`pytest -m "not multiprocess"`.
"""

import base64
import json
import os
import secrets
import signal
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

    def start(
        self, workers: int = 1, env: dict[str, str] | None = None
    ) -> tuple[int, subprocess.Popen]:
        port = free_port()
        log = open(self.tmp_path / f"relay-{port}.log", "w")  # noqa: SIM115
        command = [sys.executable, "-m", "uvicorn", "chaupal.app:create_app", "--factory"]
        command += ["--port", str(port), "--workers", str(workers), "--log-level", "warning"]
        process_env = {
            **os.environ,
            "CHAUPAL_DB": self.db,
            "CHAUPAL_ADMINS": public_key(self.admin),
            # These tests post bursts on purpose; the rate limit has its own tests.
            "CHAUPAL_MAX_EVENTS_PER_MINUTE": "1000000",
        }
        if env:
            process_env.update(env)
        process = subprocess.Popen(
            command,
            cwd=SERVER,
            env=process_env,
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
            victim.send_signal(signal.SIGKILL)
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


def test_housekeeping_runs_while_four_processes_post(relays, member):
    now = int(time.time())
    other = secrets.token_hex(32)
    store = Store(relays.db)
    store.add_member(public_key(other), "arjun")

    expired_ids = []
    for i in range(500):
        post = sign_event(
            member,
            1,
            f"expired post {i} " + ("x" * 120),
            [["t", f"old{i % 5}"], ["expiration", str(now - 31 * 86400)]],
            created_at=now - 32 * 86400 + i,
        )
        store.add_event(post)
        expired_ids.append(post["id"])

    # Add likes, hidden posts with reasons, reports, and an expired poll with votes.
    for post_id in expired_ids[:20]:
        store.add_event(sign_event(other, 7, "+", [["e", post_id], ["p", public_key(member)]], now))
    for post_id in expired_ids[20:30]:
        store.set_hidden(post_id, True, "expired spam")
    for post_id in expired_ids[30:40]:
        store.add_event(
            sign_event(other, 1984, "", [["e", post_id, "spam"], ["p", public_key(member)]], now)
        )
    expired_poll = sign_event(
        member,
        1068,
        "Old poll?",
        [
            ["option", "a", "A"],
            ["option", "b", "B"],
            ["endsAt", str(now + 3600)],
            ["expiration", str(now - 31 * 86400)],
        ],
        created_at=now - 300,
    )
    store.add_event(expired_poll)
    vote = sign_event(other, 1018, "", [["e", expired_poll["id"]], ["response", "a"]], now - 100)
    store.add_event(vote)

    live_ids = set()
    for i in range(20):
        live = sign_event(member, 1, f"live post {i}", [["t", "live"]], created_at=now - 100 + i)
        store.add_event(live)
        live_ids.add(live["id"])
    store.close()

    env = {"CHAUPAL_HOUSEKEEPING_INTERVAL": "1", "CHAUPAL_HOUSEKEEPING_BATCH_SIZE": "25"}
    started = [relays.start(env=env) for _ in range(4)]
    for port, _ in started:
        relays.wait_ready(port)

    def remaining():
        sql = "SELECT count(*) FROM events WHERE expires_at IS NOT NULL"
        return observer.db.execute(sql).fetchone()[0]

    observer = Store(relays.db)
    deadline = time.monotonic() + 10
    while remaining() == 501 and time.monotonic() < deadline:
        time.sleep(0.02)
    assert 0 < remaining() < 501
    first_posts = threading.Barrier(5, timeout=10)
    resume = threading.Event()
    stop_posting = threading.Event()
    posting_deadline = [float("inf")]

    new_ids: set[str] = set()
    latencies: list[float] = []
    errors: list[str] = []
    lock = threading.Lock()

    def post_from_worker(worker_index: int, port: int) -> None:
        ws = connect(f"ws://127.0.0.1:{port}")
        try:
            i = 0
            while i < 50 or (not stop_posting.is_set() and time.monotonic() < posting_deadline[0]):
                event = sign_event(member, 1, f"concurrent w{worker_index}-{i}", created_at=now)
                if i == 1:
                    first_posts.wait()
                    assert resume.wait(10)
                t0 = time.monotonic()
                ok = publish(ws, event)
                dt = time.monotonic() - t0
                with lock:
                    latencies.append(dt)
                    if ok:
                        new_ids.add(event["id"])
                    else:
                        errors.append(f"worker {worker_index} event {i} rejected")
                i += 1
        finally:
            ws.close()

    threads = [
        threading.Thread(target=post_from_worker, args=(idx, port))
        for idx, (port, _) in enumerate(started)
    ]
    for thread in threads:
        thread.start()
    first_posts.wait()
    before = remaining()
    deadline = time.monotonic() + 5
    while remaining() == before and time.monotonic() < deadline:
        time.sleep(0.02)
    after = remaining()
    posting_deadline[0] = time.monotonic() + 10
    resume.set()
    # Keep posting until a committed batch lowers the count (or the deadline passes).
    resumed_count = None
    overlap = False
    while any(thread.is_alive() for thread in threads) and time.monotonic() < posting_deadline[0]:
        with lock:
            acknowledged = len(new_ids)
        if acknowledged > len(threads):
            current = remaining()
            if resumed_count is None:
                resumed_count = current
            elif current < resumed_count:
                overlap = any(thread.is_alive() for thread in threads)
                stop_posting.set()
                break
        time.sleep(0.005)
    stop_posting.set()
    for thread in threads:
        thread.join()

    assert not errors
    assert len(new_ids) >= 200
    assert len(latencies) == len(new_ids)
    assert sum(dt < 0.5 for dt in latencies) / len(latencies) >= 0.95
    assert max(latencies) < 2.0
    assert 0 < after < before
    assert overlap
    observer.close()

    # Wait for background housekeeping to finish clearing expired events and dependents.
    check = Store(relays.db)
    try:
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            expired_left = check.db.execute(
                "SELECT COUNT(*) FROM events WHERE expires_at IS NOT NULL AND expires_at <= ?",
                (int(time.time()),),
            ).fetchone()[0]
            if expired_left == 0:
                break
            time.sleep(0.2)

        assert expired_left == 0
        assert (
            check.db.execute(
                "SELECT COUNT(*) FROM events WHERE kind IN (7, 1018, 1984)"
            ).fetchone()[0]
            == 0
        )
        assert check.db.execute("SELECT COUNT(*) FROM hidden_posts").fetchone()[0] == 0
        assert check.db.execute("SELECT COUNT(*) FROM hide_reasons").fetchone()[0] == 0

        remaining_ids = {row[0] for row in check.db.execute("SELECT id FROM events")}
        assert remaining_ids == live_ids | new_ids
    finally:
        check.close()

    for log_path in relays.tmp_path.glob("relay-*.log"):
        content = log_path.read_text()
        assert "Traceback" not in content
        assert "ERROR" not in content
