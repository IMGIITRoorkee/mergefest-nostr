"""Measure how the relay copes when much of campus is connected at once.

Run it from server/, with the venv active. macOS allows 256 open files per terminal by
default, and every connection is one, so raise that first:

    ulimit -n 4096
    python scripts/loadtest.py                        # 1000 clients
    python scripts/loadtest.py --slow 5               # and 5 that hardly read
    python scripts/loadtest.py --burst 300            # 300 people post at the same moment
    python scripts/loadtest.py --clients 200 --burst 5 --burst-posts 200   # or 5, 200 times each
    python scripts/loadtest.py --profile relay.prof   # and show where the relay's time goes

It starts its own relay on a free port, with a new database in a temporary folder that is
deleted afterwards. It never opens chaupal.db, and no relay needs to be running.

What it does:
    1. Makes members with fresh keys, and saves some posts for clients to load.
    2. Connects the clients. 70% ask for all posts, 20% for some authors, 10% for a hashtag.
    3. Publishes new posts, and times each one until the last client that should get it has it.
       They are sent one after another, or with --burst all at once, without waiting for the OKs.

Compare runs on the same computer only, with nothing heavy running. Times with --profile are
much slower than normal: use them for what takes the largest share, not for how long it takes.
"""

import argparse
import asyncio
import contextlib
import functools
import json
import math
import os
import pstats
import random
import secrets
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path

from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed

from chaupal.events import public_key, sign_event
from chaupal.filters import matches
from chaupal.store import Store

SERVER_DIR = Path(__file__).resolve().parent.parent
SUB_ID = "load"
TAGS = ["quiz", "mess", "midsem", "astro", "lost", "sports", "music", "hostel"]
WORDS = "the quiz tonight is in LHC and dinner after that bring a friend and your id card".split()


@dataclass
class Post:
    """A published post, and which clients have received it so far."""

    expected: int
    sent_at: float
    delays: list[float] = field(default_factory=list)
    reached_all: asyncio.Event = field(default_factory=asyncio.Event)


@dataclass
class Results:
    connect_seconds: float = 0
    failed: int = 0
    dropped: int = 0
    slow_dropped: int = 0
    posting_seconds: float = 0
    tester_busy: float = 0
    rejected: list[str] = field(default_factory=list)
    posts: list[Post] = field(default_factory=list)
    probes: list[float] = field(default_factory=list)


# ------------------------------------------------------------------- test data


def make_post(secret: str, rng: random.Random, created_at: int | None = None) -> dict:
    """A post of about 200 characters with one hashtag."""
    text = " ".join(rng.choice(WORDS) for _ in range(45))
    return sign_event(secret, 1, text, [["t", rng.choice(TAGS)]], created_at)


def fill_database(path: Path, members: list[str], saved_posts: int, rng: random.Random) -> None:
    store = Store(str(path))
    try:
        for number, secret in enumerate(members):
            store.add_member(public_key(secret), f"member{number}")
        now = int(time.time())
        for number in range(saved_posts):
            store.add_event(make_post(rng.choice(members), rng, now - 60 * (number + 1)))
    finally:
        store.close()


def make_filters(count: int, members: list[str], rng: random.Random) -> list[dict]:
    """One subscription per client: 70% all posts, 20% some authors, 10% a hashtag."""
    pubkeys = [public_key(secret) for secret in members]
    filters = []
    for number in range(count):
        share = number / count
        if share < 0.7:
            filters.append({"kinds": [1], "limit": 200})
        elif share < 0.9:
            authors = rng.sample(pubkeys, min(10, len(pubkeys)))
            filters.append({"kinds": [1], "authors": authors, "limit": 200})
        else:
            filters.append({"kinds": [1], "#t": [rng.choice(TAGS)], "limit": 200})
    rng.shuffle(filters)
    return filters


# ------------------------------------------------------------------- the relay


def start_relay(
    db_path: Path, port: int, log, profile: str | None, workers: int
) -> subprocess.Popen:
    command = [sys.executable]
    if profile:
        command += ["-m", "cProfile", "-o", str(Path(profile).resolve())]
    command += ["-m", "uvicorn", "chaupal.app:create_app", "--factory"]
    command += ["--host", "127.0.0.1", "--port", str(port), "--log-level", "warning"]
    command += ["--workers", str(workers)]
    env = {**os.environ, "CHAUPAL_DB": str(db_path)}
    return subprocess.Popen(command, cwd=SERVER_DIR, env=env, stdout=log, stderr=log)


async def wait_until_ready(relay: subprocess.Popen, port: int) -> None:
    for _ in range(200):
        if relay.poll() is not None:
            break
        try:
            _, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.close()
            return
        except OSError:
            await asyncio.sleep(0.1)
    raise RuntimeError("the relay didn't start")


def stop_relay(relay: subprocess.Popen) -> None:
    if relay.poll() is None:
        # The same as Ctrl+C, so that cProfile still writes its file.
        if sys.platform == "win32":
            # Windows can't send Ctrl+C to one process: end it and its workers.
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(relay.pid)], capture_output=True)
        else:
            relay.send_signal(signal.SIGINT)
        try:
            relay.wait(timeout=30)
        except subprocess.TimeoutExpired:
            relay.kill()
            relay.wait()


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


# ----------------------------------------------------------------- the clients


@functools.lru_cache(maxsize=4096)
def parse(text: str) -> tuple[str, str]:
    """The type of a message, and the event's id if it has one.

    All clients use the same subscription id, so they get the same text. Parsing it only
    once keeps the load tester from being busier than the relay it measures.
    """
    message = json.loads(text)
    return message[0], message[2]["id"] if message[0] == "EVENT" else ""


class LoadTest:
    def __init__(self, url: str, options: argparse.Namespace, members: list[str]):
        self.url = url
        self.options = options
        self.members = members
        self.rng = random.Random(19)
        self.results = Results()
        self.posts: dict[str, Post] = {}
        self.open_filters: list[dict] = []
        self.sockets: list = []
        self.finished = False
        self.last_delivery = 0.0

    async def run(self) -> Results:
        filters = make_filters(self.options.clients, self.members, self.rng)
        # Connecting is done in batches: macOS refuses connections beyond 128 waiting ones.
        gate = asyncio.Semaphore(self.options.connect_at_once)
        slow = [asyncio.create_task(self.slow_client()) for _ in range(self.options.slow)]
        if slow:
            await asyncio.sleep(1)

        started = time.perf_counter()
        ready = [asyncio.get_running_loop().create_future() for _ in filters]
        readers = [
            asyncio.create_task(self.client(filter_, is_ready, gate))
            for filter_, is_ready in zip(filters, ready, strict=True)
        ]
        self.results.failed = (await asyncio.gather(*ready)).count(False)
        self.results.connect_seconds = time.perf_counter() - started
        print(f"{len(self.open_filters)} clients are connected. Posting...", file=sys.stderr)

        await asyncio.sleep(1)
        extra = []
        if self.options.hold_lock:
            extra = [asyncio.create_task(self.probe()) for _ in range(self.options.probes)]
            await asyncio.sleep(0.5)  # let the probes settle before anything is slow
            self.results.probes.clear()
            locked = asyncio.Event()
            extra.append(asyncio.create_task(self.hold_write_lock(locked)))
            await locked.wait()
        await (self.publish_burst() if self.options.burst else self.publish_all())
        for task in extra:
            task.cancel()
        await asyncio.gather(*extra, return_exceptions=True)

        self.finished = True
        for task in slow:
            task.cancel()
        await asyncio.gather(*(ws.close() for ws in self.sockets), return_exceptions=True)
        await asyncio.gather(*readers, *slow, return_exceptions=True)
        return self.results

    async def client(self, filter_: dict, ready: asyncio.Future, gate: asyncio.Semaphore) -> None:
        """Connect, subscribe, and note when each new post arrives."""
        try:
            async with gate:
                ws = await connect(
                    self.url, compression=self.compression, open_timeout=60, ping_interval=None
                )
                self.sockets.append(ws)
                await ws.send(json.dumps(["REQ", SUB_ID, filter_]))
                while parse(await ws.recv())[0] != "EOSE":
                    pass
        except (OSError, TimeoutError, asyncio.TimeoutError, ConnectionClosed):
            ready.set_result(False)
            return
        self.open_filters.append(filter_)
        ready.set_result(True)

        # The loop ends quietly after a normal close, and raises if the relay dropped us.
        with contextlib.suppress(ConnectionClosed):
            async for text in ws:
                now = time.perf_counter()
                post = self.posts.get(parse(text)[1])
                if post:
                    post.delays.append(now - post.sent_at)
                    self.last_delivery = now
                    if len(post.delays) >= post.expected:
                        post.reached_all.set()
        if not self.finished:
            self.results.dropped += 1
            self.open_filters.remove(filter_)

    async def slow_client(self) -> None:
        """Load the feed several times, but hardly read: a phone that reloads on bad Wi-Fi.

        One load is about 130 KB compressed. The operating system's buffers hold several of
        those, and the relay only has to wait for a client once they are full. On macOS that
        took between 0.75 and 1 MB, so --slow-loads must add up to more than that.
        """
        sock = socket.socket()
        # A small buffer, so that what isn't read piles up at the relay and not here.
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        sock.setblocking(False)
        host, port = self.url.removeprefix("ws://").split(":")
        await asyncio.get_running_loop().sock_connect(sock, (host, int(port)))
        ws = await connect(
            self.url, sock=sock, compression=self.compression, max_queue=1, ping_interval=None
        )
        try:
            for _ in range(self.options.slow_loads):
                await ws.send(json.dumps(["REQ", SUB_ID, {"kinds": [1], "limit": 500}]))
            while True:
                await ws.recv()
                await asyncio.sleep(self.options.slow_delay)
        except ConnectionClosed:
            self.results.slow_dropped += 1
        finally:
            ws.transport.abort()

    @property
    def compression(self) -> str | None:
        return None if self.options.no_compression else "deflate"

    # --------------------------------------------------- another writer, and a reader

    async def probe(self) -> None:
        """Time a small REQ over and over. It only reads, so no write lock should delay it."""
        ws = await connect(self.url, compression=self.compression, ping_interval=None)
        self.sockets.append(ws)
        message = json.dumps(["REQ", "probe", {"kinds": [1], "limit": 1}])
        with contextlib.suppress(ConnectionClosed):
            while True:
                await asyncio.sleep(0.05)
                started = time.perf_counter()
                await ws.send(message)
                while json.loads(await ws.recv())[0] != "EOSE":
                    pass
                self.results.probes.append(time.perf_counter() - started)
                await ws.send(json.dumps(["CLOSE", "probe"]))

    async def hold_write_lock(self, locked: asyncio.Event) -> None:
        """Be the second writer: take SQLite's write lock and keep it for a while."""
        db = sqlite3.connect(self.options.db_path, isolation_level=None, timeout=30)
        try:
            db.execute("BEGIN IMMEDIATE")
            locked.set()
            await asyncio.sleep(self.options.hold_lock)
            db.execute("COMMIT")
        finally:
            db.close()

    # ------------------------------------------------------------- publishing

    async def publish_all(self) -> None:
        """Publish the posts, each from a member's own connection."""
        gate = asyncio.Semaphore(self.options.posts_at_once)
        authors = [self.rng.choice(self.members) for _ in range(self.options.posts)]
        sockets = [
            await connect(self.url, compression=self.compression, ping_interval=None)
            for _ in authors
        ]
        started, cpu_started = time.perf_counter(), time.process_time()
        await asyncio.gather(
            *(self.publish(ws, secret, gate) for ws, secret in zip(sockets, authors, strict=True))
        )
        self.results.posting_seconds = time.perf_counter() - started
        self.results.tester_busy = (
            time.process_time() - cpu_started
        ) / self.results.posting_seconds
        self.sockets += sockets

    async def publish(self, ws, secret: str, gate: asyncio.Semaphore) -> None:
        """Publish one post, and wait until it has reached everyone or --timeout has passed."""
        async with gate:
            event = make_post(secret, self.rng)
            expected = sum(matches(filter_, event) for filter_ in self.open_filters)
            post = Post(expected, time.perf_counter())
            self.posts[event["id"]] = post
            self.results.posts.append(post)
            await ws.send(json.dumps(["EVENT", event]))
            try:
                await asyncio.wait_for(post.reached_all.wait(), self.options.timeout)
                reply = json.loads(await asyncio.wait_for(ws.recv(), self.options.timeout))
                if reply[:3] != ["OK", event["id"], True]:
                    self.results.rejected.append(str(reply))
            except (TimeoutError, asyncio.TimeoutError):
                pass
            except ConnectionClosed:
                self.results.rejected.append("the poster was disconnected")

    async def publish_burst(self) -> None:
        """Publish from many connections at once, each as fast as it can."""
        sockets = [
            await connect(self.url, compression=self.compression, ping_interval=None)
            for _ in range(self.options.burst)
        ]
        self.sockets += sockets
        # Sign everything first, so that signing doesn't slow the burst down.
        batches = [
            [make_post(self.rng.choice(self.members), self.rng) for _ in range(posts)]
            for posts in [self.options.burst_posts] * len(sockets)
        ]
        # The messages too, so that they arrive as close together as possible.
        texts = {event["id"]: json.dumps(["EVENT", event]) for batch in batches for event in batch}
        for event in (event for batch in batches for event in batch):
            expected = sum(matches(filter_, event) for filter_ in self.open_filters)
            post = self.posts[event["id"]] = Post(expected, math.inf)
            self.results.posts.append(post)

        started, cpu_started = time.perf_counter(), time.process_time()
        self.last_delivery = started
        await asyncio.gather(
            *(
                self.post_batch(ws, {event["id"]: texts[event["id"]] for event in batch})
                for ws, batch in zip(sockets, batches, strict=True)
            )
        )
        # Readers that were dropped never get the rest, so stop once nothing arrives any more.
        while not all(len(post.delays) >= post.expected for post in self.results.posts):
            if time.perf_counter() - self.last_delivery > self.options.timeout:
                break
            await asyncio.sleep(0.05)
        self.results.posting_seconds = self.last_delivery - started
        self.results.tester_busy = (time.process_time() - cpu_started) / (
            time.perf_counter() - started
        )

    async def post_batch(self, ws, texts: dict[str, str]) -> None:
        async def read_replies() -> None:
            for _ in texts:
                reply = json.loads(await ws.recv())
                if reply[0] != "OK" or reply[2] is not True:
                    self.results.rejected.append(str(reply))

        replies = asyncio.create_task(read_replies())
        try:
            for event_id, text in texts.items():
                self.posts[event_id].sent_at = time.perf_counter()
                await ws.send(text)
            await replies
        except ConnectionClosed:
            self.results.rejected.append("a poster was disconnected")
        finally:
            replies.cancel()


# ------------------------------------------------------------------ the report


def percentile(values: list[float], percent: float) -> float:
    """The smallest value that at least this many percent of the values don't exceed."""
    ordered = sorted(values)
    position = -(-len(ordered) * percent // 100)
    return ordered[max(int(position) - 1, 0)]


def spread(values: list[float]) -> str:
    """p50 / p95 / max, in milliseconds. Infinity stands for something that never arrived."""
    if not values:
        return "-"
    picked = (percentile(values, 50), percentile(values, 95), max(values))
    return " / ".join("never" if v == math.inf else f"{v * 1000:,.0f} ms" for v in picked)


def print_report(options: argparse.Namespace, results: Results) -> None:
    complete = [p for p in results.posts if len(p.delays) >= p.expected]
    last = [max(p.delays, default=0) if p in complete else math.inf for p in results.posts]
    arrived = [delay for post in results.posts for delay in post.delays]
    wanted = sum(post.expected for post in results.posts)
    each = arrived + [math.inf] * (wanted - len(arrived))
    connected = options.clients - results.failed
    receivers = [post.expected for post in results.posts]
    rows = [
        ("Clients connected", f"{connected} of {options.clients}, plus {options.slow} slow"),
        ("All connected and loaded (EOSE)", f"{results.connect_seconds:.1f} s"),
        ("Clients that should get a post", f"{min(receivers)} to {max(receivers)}"),
        ("Post to last client, p50 / p95 / max", spread(last)),
        ("Post to each client, p50 / p95 / max", spread(each)),
        ("Posts that reached everyone", f"{len(complete)} of {len(results.posts)}"),
        ("Deliveries that arrived", f"{len(arrived):,} of {wanted:,}"),
        ("Posts per second", f"{len(complete) / results.posting_seconds:.1f}"),
        ("Dropped connections", f"{results.dropped} normal, {results.slow_dropped} slow"),
        ("Load tester's own CPU while posting", f"{results.tester_busy:.0%} of one core"),
    ]
    if options.hold_lock:
        rows.append(
            (
                f"Small REQ while locked for {options.hold_lock:g} s, p50 / p95 / max",
                spread(results.probes),
            )
        )
        slow = sum(delay > 1 for delay in results.probes)
        rows.append(("Small REQs that took over 1 s", f"{slow} of {len(results.probes)}"))
    width = max(len(name) for name, _ in rows)
    value_width = max(len(value) for _, value in rows)
    print(f"\n| {'Measured':<{width}} | {'Result':<{value_width}} |")
    print(f"| {'-' * width} | {'-' * value_width} |")
    for name, value in rows:
        print(f"| {name:<{width}} | {value:<{value_width}} |")
    for problem in results.rejected:
        print(f"Post not accepted: {problem}")


def print_profile(path: str) -> None:
    """Show which functions the relay spent its time in."""
    print("\nThe relay's own functions, with everything they call (cumtime):")
    pstats.Stats(path).strip_dirs().sort_stats("cumtime").print_stats(
        r"^(relay|store|filters|events)\.py", 12
    )
    print("Functions that took the most time themselves (tottime):")
    pstats.Stats(path).strip_dirs().sort_stats("tottime").print_stats(20)


# ------------------------------------------------------------------------ main


def parse_options() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Measure the relay with many clients connected.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    add = parser.add_argument
    add("--clients", type=int, default=1000, help="how many clients connect")
    add("--slow", type=int, default=0, help="how many more clients hardly read")
    add("--slow-delay", type=float, default=1.0, help="seconds a slow client waits per message")
    add("--slow-loads", type=int, default=10, help="how often a slow client loads the feed")
    add("--posts", type=int, default=20, help="how many posts to publish")
    add("--posts-at-once", type=int, default=1, help="how many posts may be on their way at once")
    add("--burst", type=int, default=0, help="post from this many connections at once instead")
    add("--burst-posts", type=int, default=1, help="how many posts each of those sends")
    add("--members", type=int, default=50, help="how many members there are")
    add("--saved-posts", type=int, default=500, help="posts in the database at the start")
    add("--connect-at-once", type=int, default=100, help="how many clients connect together")
    add("--timeout", type=float, default=10, help="seconds to wait for a post to reach everyone")
    add("--no-compression", action="store_true", help="don't compress messages, as browsers do")
    add("--workers", type=int, default=1, help="how many relay processes")
    add("--hold-lock", type=float, default=0, help="seconds another writer holds the write lock")
    add("--probes", type=int, default=8, help="clients that time a REQ while the lock is held")
    add("--profile", metavar="FILE", help="run the relay under cProfile and save the result")
    options = parser.parse_args()
    for name in ("clients", "posts", "posts_at_once", "burst_posts", "members", "connect_at_once"):
        if getattr(options, name) < 1:
            parser.error(f"--{name.replace('_', '-')} must be at least 1")
    return options


def check_open_files(needed: int) -> None:
    try:
        import resource
    except ImportError:  # Windows has no such limit.
        return
    allowed = resource.getrlimit(resource.RLIMIT_NOFILE)[0]
    if allowed != resource.RLIM_INFINITY and allowed < needed:
        sys.exit(
            f"This needs {needed} open files but only {allowed} are allowed. Run: ulimit -n 4096"
        )


async def measure(options: argparse.Namespace, members: list[str], folder: Path) -> Results:
    port = free_port()
    with open(folder / "relay.log", "w+") as log:
        options.db_path = folder / "loadtest.db"
        relay = start_relay(options.db_path, port, log, options.profile, options.workers)
        try:
            await wait_until_ready(relay, port)
            return await LoadTest(f"ws://127.0.0.1:{port}", options, members).run()
        finally:
            stop_relay(relay)
            log.seek(0)
            if errors := log.read().strip():
                print(f"The relay's log ends with:\n{errors[-2000:]}", file=sys.stderr)


def main() -> None:
    options = parse_options()
    check_open_files(options.clients + options.slow + max(options.posts, options.burst) + 50)
    members = [secrets.token_hex(32) for _ in range(options.members)]
    with tempfile.TemporaryDirectory(prefix="chaupal-loadtest-") as name:
        folder = Path(name)
        fill_database(folder / "loadtest.db", members, options.saved_posts, random.Random(19))
        results = asyncio.run(measure(options, members, folder))
    print_report(options, results)
    if options.profile:
        print_profile(options.profile)


if __name__ == "__main__":
    main()
