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
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.request
from contextlib import ExitStack, closing
from pathlib import Path

import pytest
from old_databases.make import OLD_DATABASES, extract, load
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

from chaupal.events import public_key, sign_event
from chaupal.migrations import MIGRATIONS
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

    def start(self, workers: int = 1, server: Path = SERVER) -> tuple[int, subprocess.Popen]:
        """`server` can be an older copy of this folder, to run its code instead."""
        port = free_port()
        log = open(self.tmp_path / f"relay-{port}.log", "w")  # noqa: SIM115
        command = [sys.executable, "-m", "uvicorn", "chaupal.app:create_app", "--factory"]
        command += ["--port", str(port), "--workers", str(workers), "--log-level", "warning"]
        process = subprocess.Popen(
            command,
            cwd=server,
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

    def log(self, port: int) -> str:
        return (self.tmp_path / f"relay-{port}.log").read_text()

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


# ------------------------------------------------------------------- upgrading


def add_member(path: str) -> str:
    """Add a member who can post, without opening the database with this code."""
    secret = secrets.token_hex(32)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "INSERT INTO members (pubkey, handle, role, joined_at)"
            " VALUES (?, 'arjun', 'student', 0)",
            (public_key(secret),),
        )
    return secret


@pytest.mark.parametrize("old", OLD_DATABASES, ids=lambda path: path.stem)
def test_four_processes_upgrade_an_old_database_together(relays, old):
    load(old, relays.db)
    secret = add_member(relays.db)
    version = int(old.stem[1])
    # Enough posts that the others arrive while the first is still upgrading.
    posts_before = [sign_event("01" * 32, 1, "x", [["t", "many"]])]
    with closing(sqlite3.connect(relays.db)) as db, db:
        db.executemany(
            "INSERT INTO events (id, pubkey, created_at, kind, raw) VALUES (?, ?, ?, ?, ?)",
            [
                (f"{i:064x}", e["pubkey"], i, 1, json.dumps({**e, "id": f"{i:064x}"}))
                for e in posts_before
                for i in range(30_000)
            ],
        )

    started = start_four(relays)
    assert all(process.poll() is None for _, process in started)
    logs = "".join(relays.log(port) for port, _ in started)
    for number in range(version + 1, len(MIGRATIONS) + 1):
        assert logs.count(f"Upgraded the database to version {number} ") == 1
    assert "locked" not in logs

    reader, _ = subscribe(relays, started[0][0])
    event = sign_event(secret, 1, "after the upgrade")
    assert publish(relays.connect(started[3][0]), event)
    assert collect(reader, {event["id"]}) == [event["id"]]


# The last commit before there was one list of migrations.
OLD_CODE = "1bd9762b23beb00245df98930ef3474662c0a981"


@pytest.fixture
def old_server(tmp_path):
    """server/ as it was at OLD_CODE. CI only has the newest commit, so fetch it if needed."""

    def git(*command):
        return subprocess.run(["git", *command], cwd=SERVER, capture_output=True, text=True)

    if git("cat-file", "-e", OLD_CODE).returncode:
        fetched = git("fetch", "--depth=1", "origin", OLD_CODE)
        if fetched.returncode:
            assert not os.environ.get("CI"), fetched.stderr
            pytest.skip(f"needs commit {OLD_CODE[:7]}: {fetched.stderr}")
    server = extract(OLD_CODE, tmp_path / "old")
    # Make sure the "old" process below really runs the old code.
    where = subprocess.run(
        [sys.executable, "-c", "import chaupal; print(chaupal.__file__)"],
        cwd=server,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    assert Path(where.strip()).resolve().is_relative_to(server.resolve())
    return server


def stored_ids(relays, port, filter_: dict) -> set[str]:
    ws = relays.connect(port)
    send(ws, "REQ", "stored", filter_)
    ids = set()
    while (message := receive(ws))[0] == "EVENT":
        ids.add(message[2]["id"])
    return ids


def test_an_old_and_a_new_process_share_the_database(relays, old_server):
    load(OLD_DATABASES[-1], relays.db)
    member = add_member(relays.db)
    old, old_process = relays.start(server=old_server)
    relays.wait_ready(old)
    watch_old, _ = subscribe(relays, old)

    # The new process upgrades the database while the old one is running and connected.
    new, _ = relays.start()
    relays.wait_ready(new)
    assert f"to version {len(MIGRATIONS)} " in relays.log(new)
    watch_new, _ = subscribe(relays, new)

    # Posts reach both, with their tags and expiry, whichever process saved them.
    soon = str(int(time.time()) + 4)
    sent, expiring = [], []
    for port in (old, new):
        writer = relays.connect(port)
        kept = sign_event(member, 1, f"kept {port}", [["t", "upgrade"]])
        expires = sign_event(member, 1, f"expires {port}", [["t", "upgrade"], ["expiration", soon]])
        assert publish(writer, kept) and publish(writer, expires)
        sent += [kept["id"], expires["id"]]
        expiring.append(expires["id"])
    for ws in (watch_old, watch_new):
        assert sorted(collect(ws, set(sent))) == sorted(sent)
    while time.time() <= int(soon) + 1:
        time.sleep(0.1)
    for port in (old, new):
        assert stored_ids(relays, port, {"#t": ["upgrade"]}) == set(sent) - set(expiring)

    # A hide through either one covers both.
    kept_old, kept_new = sent[0], sent[2]
    assert admin_post(relays, old, f"/api/admin/posts/{kept_old}/hide") == 200
    assert admin_post(relays, new, f"/api/admin/posts/{kept_new}/hide") == 200
    for port in (old, new):
        assert stored_ids(relays, port, {"#t": ["upgrade"]}) == set()

    # So does a ban.
    with closing(Store(relays.db)) as store:
        store.ban_member("arjun")
    for port in (old, new):
        assert not publish(relays.connect(port), sign_event(member, 1, "banned"))

    # Then the old process stops, and the relay carries on without it.
    old_process.terminate()
    old_process.wait(10)
    assert stored_ids(relays, new, {"#t": ["quiz"], "kinds": [1]}) == {"03" * 32}
