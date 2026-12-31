"""Slow, stuck and busy clients. These use a fake WebSocket, to control how fast each one reads."""

import asyncio
import json
import sqlite3
import threading
import time
from contextlib import asynccontextmanager, closing

import pytest

from chaupal import relay as relay_module
from chaupal.events import sign_event
from chaupal.relay import Relay


class FakeSocket:
    """A client that takes `delay` seconds to read each message, or never finishes if `stuck`."""

    def __init__(self, delay: float = 0, stuck: bool = False):
        self.delay = delay
        self.stuck = stuck
        self.incoming: asyncio.Queue = asyncio.Queue()
        self.got: list[list] = []
        self.closed_with: int | None = None

    def say(self, *message) -> None:
        self.incoming.put_nowait({"type": "websocket.receive", "text": json.dumps(message)})

    def disconnect(self) -> None:
        self.incoming.put_nowait({"type": "websocket.disconnect", "code": 1000})

    async def accept(self) -> None:
        pass

    async def receive(self) -> dict:
        return await self.incoming.get()

    async def send_text(self, text: str) -> None:
        await self.take()
        self.got.append(json.loads(text))

    async def close(self, code: int) -> None:
        await self.take()
        self.closed_with = code

    async def take(self) -> None:
        if self.stuck:
            await asyncio.Event().wait()
        await asyncio.sleep(self.delay)


@pytest.fixture
def relay(store, settings):
    settings.max_queue = 10
    # These tests post bursts on purpose; the rate limit has its own tests.
    settings.max_events_per_minute = 1_000_000
    return Relay(store, settings)


@asynccontextmanager
async def connected(relay: Relay, *sockets: FakeSocket):
    """Serve these sockets, then disconnect them and check that no task is left behind."""
    before = asyncio.all_tasks()
    serving = [asyncio.create_task(relay.serve(socket)) for socket in sockets]
    await until(lambda: len(relay.clients) == len(sockets))
    yield serving
    for socket in sockets:
        socket.disconnect()
    await asyncio.wait_for(asyncio.gather(*serving), 5)
    assert relay.clients == set()
    assert asyncio.all_tasks() == before


async def until(condition, seconds: float = 10) -> None:
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, "waited too long"
        await asyncio.sleep(0.001)


def make_posts(secret: str, count: int, created_at: int) -> list[dict]:
    return [sign_event(secret, 1, f"post {i}", created_at=created_at + i) for i in range(count)]


def test_steady_client_gets_its_whole_feed_while_others_post(relay, store, member_key):
    saved = make_posts(member_key, 500, created_at=1000)
    for event in saved:
        store.add_event(event)
    new = make_posts(member_key, 50, created_at=5000)

    async def run():
        reader, poster = FakeSocket(delay=0.001), FakeSocket()
        async with connected(relay, reader, poster):
            reader.say("REQ", "feed", {"kinds": [1]})
            await until(lambda: len(reader.got) >= 20)
            for event in new:
                poster.say("EVENT", event)
            await until(lambda: len(poster.got) == 50)
            # All 50 were posted during the load, and that is five times the limit.
            assert len(reader.got) < 500

            await until(lambda: len(reader.got) >= 551)
            assert len(relay.clients) == 2
        assert reader.closed_with is None
        assert reader.got == [
            *(["EVENT", "feed", event] for event in reversed(saved)),
            ["EOSE", "feed"],
            *(["EVENT", "feed", event] for event in new),
        ]

    asyncio.run(run())


def test_live_events_for_another_subscription_do_not_drop_a_loading_client(
    relay, store, member_key
):
    for event in make_posts(member_key, 200, created_at=1000):
        store.add_event(event)
    new = make_posts(member_key, 50, created_at=5000)

    async def run():
        reader = FakeSocket(delay=0.001)
        async with connected(relay, reader):
            reader.say("REQ", "live", {"since": 5000})
            reader.say("REQ", "feed", {"until": 4000})
            await until(lambda: len(reader.got) >= 20)
            for event in new:
                relay.broadcast(event)
            await until(lambda: len(reader.got) == 252)
        assert [m[2] for m in reader.got if m[:2] == ["EVENT", "live"]] == new

    asyncio.run(run())


def test_stuck_client_is_dropped_without_holding_up_anyone(relay, member_key, monkeypatch):
    monkeypatch.setattr(relay_module, "GOODBYE_SECONDS", 0.1)
    posts = make_posts(member_key, 30, created_at=1000)

    async def run():
        stuck, others = FakeSocket(), [FakeSocket() for _ in range(5)]
        async with connected(relay, stuck, *others) as serving:
            for socket in (stuck, *others):
                socket.say("REQ", "feed", {})
            await until(lambda: all(s.got == [["EOSE", "feed"]] for s in (stuck, *others)))
            stuck.stuck = True

            for event in posts:
                started = time.monotonic()
                relay.broadcast(event)
                assert time.monotonic() - started < 0.1
                await asyncio.sleep(0.001)
            # It left the relay at once, and the NOTICE and the close gave up soon after.
            assert len(relay.clients) == 5
            await asyncio.wait_for(asyncio.shield(serving[0]), 1)
            assert stuck.closed_with is None

            await until(lambda: all(len(s.got) == 31 for s in others))
        for socket in others:
            assert socket.got[1:] == [["EVENT", "feed", event] for event in posts]

    asyncio.run(run())


def test_client_whose_queue_fills_up_is_told_why(relay, member_key):
    async def run():
        slow = FakeSocket()
        async with connected(relay, slow) as serving:
            slow.say("REQ", "feed", {})
            await until(lambda: slow.got == [["EOSE", "feed"]])
            slow.delay = 0.05
            posts = make_posts(member_key, 11, created_at=1000)
            for event in posts[:10]:
                relay.broadcast(event)
            assert len(relay.clients) == 1
            relay.broadcast(posts[10])
            assert len(relay.clients) == 0
            await asyncio.wait_for(asyncio.shield(serving[0]), 5)
        assert slow.got[-1] == [
            "NOTICE",
            "error: you read too slowly, so you were disconnected",
        ]
        assert slow.closed_with == 1013

    asyncio.run(run())


def test_client_that_gets_stuck_while_loading_is_dropped(relay, store, member_key, monkeypatch):
    # Live events don't count during a load, so only the time limit can catch this one.
    monkeypatch.setattr(relay_module, "STUCK_SECONDS", 0.1)
    monkeypatch.setattr(relay_module, "GOODBYE_SECONDS", 0.1)
    for event in make_posts(member_key, 50, created_at=1000):
        store.add_event(event)

    async def run():
        stuck = FakeSocket(stuck=True)
        async with connected(relay, stuck) as serving:
            stuck.say("REQ", "feed", {})
            await asyncio.wait_for(asyncio.shield(serving[0]), 5)
            assert relay.clients == set()

    asyncio.run(run())


def test_posts_saved_around_a_req_arrive_exactly_once(relay, member_key):
    posts = make_posts(member_key, 20, created_at=1000)

    async def run():
        # Subscribe at many different moments while a poster, slow to take its OKs, is posting.
        poster, readers = FakeSocket(delay=0.005), [FakeSocket() for _ in range(20)]
        async with connected(relay, poster, *readers):
            for event, reader in zip(posts, readers, strict=True):
                poster.say("EVENT", event)
                reader.say("REQ", "feed", {})
                await asyncio.sleep(0.003)
            await until(lambda: len(poster.got) == 20)
            await until(lambda: all(len(reader.got) >= 21 for reader in readers))
            await asyncio.sleep(0.05)
        for reader in readers:
            ids = sorted(m[2]["id"] for m in reader.got if m[0] == "EVENT")
            assert ids == sorted(event["id"] for event in posts)

    asyncio.run(run())


def test_answers_wait_for_room_and_stay_in_order(relay):
    async def run():
        slow = FakeSocket(delay=0.001)
        async with connected(relay, slow):
            (client,) = relay.clients
            longest = 0
            for i in range(50):
                slow.say(f"WHAT{i}")
            while len(slow.got) < 50:
                longest = max(longest, client.queue.qsize())
                await asyncio.sleep(0)
            assert longest <= relay.settings.max_queue
        assert slow.got == [
            ["NOTICE", f"error: can't handle this WHAT{i} message"] for i in range(50)
        ]

    asyncio.run(run())


def test_disconnecting_while_loading_leaves_no_tasks(relay, store, member_key):
    for event in make_posts(member_key, 50, created_at=1000):
        store.add_event(event)

    class Gone(FakeSocket):
        async def send_text(self, text: str) -> None:
            if len(self.got) == 5:
                raise RuntimeError("the connection is closed")
            await super().send_text(text)

    async def run():
        gone = Gone()
        # connected() checks the tasks.
        async with connected(relay, gone) as serving:
            gone.say("REQ", "feed", {})
            await asyncio.wait_for(asyncio.shield(serving[0]), 5)

    asyncio.run(run())


def test_event_becomes_json_once_per_broadcast(relay, member_key, monkeypatch):
    event = sign_event(member_key, 1, "नमस्ते")
    made = []
    to_json = relay_module.to_json
    monkeypatch.setattr(relay_module, "to_json", lambda v: made.append(v) or to_json(v))

    async def run():
        sockets = [FakeSocket() for _ in range(3)]
        async with connected(relay, *sockets):
            for i, socket in enumerate(sockets):
                socket.say("REQ", f'sub "{i}"', {})
            await until(lambda: all(len(s.got) == 1 for s in sockets))
            relay.broadcast(event)
            await until(lambda: all(len(s.got) == 2 for s in sockets))
        for i, socket in enumerate(sockets):
            assert socket.got[1] == ["EVENT", f'sub "{i}"', event]
        assert made.count(event) == 1

    asyncio.run(run())


def test_burst_of_posts_drops_no_healthy_reader(relay, member_key):
    posts = make_posts(member_key, 300, created_at=1000)

    async def run():
        readers, posters = [FakeSocket() for _ in range(5)], [FakeSocket() for _ in posts]
        async with connected(relay, *readers, *posters):
            for reader in readers:
                reader.say("REQ", "feed", {})
            await until(lambda: all(reader.got == [["EOSE", "feed"]] for reader in readers))

            # All at the same moment, and 30 times what a queue may hold.
            for poster, event in zip(posters, posts, strict=True):
                poster.say("EVENT", event)
            await until(lambda: all(len(poster.got) == 1 for poster in posters))
            await until(lambda: all(len(r.got) == 301 or r.closed_with for r in readers))
            assert len(relay.clients) == 305
        for reader in readers:
            assert reader.closed_with is None
            assert reader.got[1:] == [["EVENT", "feed", event] for event in posts]
        assert [p.got for p in posters] == [[["OK", event["id"], True, ""]] for event in posts]

    asyncio.run(run())


def test_post_hidden_while_a_feed_loads(relay, store, member_key):
    saved = make_posts(member_key, 50, created_at=1000)
    for event in saved:
        store.add_event(event)
    new = sign_event(member_key, 1, "hello", created_at=5000)
    feed = "chaupal-feed:1"

    async def run():
        reader, poster = FakeSocket(delay=0.001), FakeSocket()
        async with connected(relay, reader, poster):
            reader.say("REQ", feed, {"kinds": [1]})
            await until(lambda: len(reader.got) >= 5)
            poster.say("EVENT", new)
            await until(lambda: poster.got)
            # The poster's OK can arrive before the feed reader has queued the live event.
            client = next(c for c in relay.clients if c.websocket is reader)
            await until(lambda: client.held)
            for event in (saved[0], new):
                assert store.set_hidden(event["id"], True)
                relay.wake()  # as the admin API does; the feed carries the new version
            await until(lambda: reader.got[-1] == ["VISIBILITY", feed, relay.visibility_version])

        # The oldest saved post wasn't queued yet, so it never goes out. The new one was already
        # waiting for the EOSE, so the feed has to hear about the change after it.
        assert ["EVENT", feed, saved[0]] not in reader.got
        eose = reader.got.index(["EOSE", feed])
        assert reader.got[eose + 1] == ["EVENT", feed, new]
        assert [m[0] for m in reader.got[eose + 2 :]] == ["VISIBILITY", "VISIBILITY"]

    asyncio.run(run())


def test_a_client_that_leaves_mid_write_keeps_the_next_write_waiting(
    relay, store, member_key, monkeypatch
):
    first, second = make_posts(member_key, 2, created_at=1000)
    add_event = store.add_event
    started: list[str] = []
    release = threading.Event()

    def slow_add(event):
        started.append(event["id"])
        if event["id"] == first["id"]:
            assert release.wait(5)
        return add_event(event)

    monkeypatch.setattr(store, "add_event", slow_add)

    async def run():
        leaver, other = FakeSocket(), FakeSocket()
        async with connected(relay, leaver, other) as serving:
            other.say("REQ", "feed", {"kinds": [1]})
            await until(lambda: ["EOSE", "feed"] in other.got)
            leaver.say("REQ", "mine", {"kinds": [1]})
            leaver.say("EVENT", first)
            await until(lambda: started)
            (client,) = [c for c in relay.clients if c.websocket is leaver]
            relay.drop(client, "gone")
            other.say("EVENT", second)
            await asyncio.sleep(0.2)
            assert started == [first["id"]]
            release.set()
            await until(lambda: ["OK", second["id"], True, ""] in other.got)
            await asyncio.wait_for(serving[0], 5)
            assert client.held == [] and client.before_ok == []
            await until(lambda: ["EVENT", "feed", first] in other.got)

    asyncio.run(run())


def test_first_subscription_gets_a_post_saved_as_its_snapshot_ends(
    relay, store, member_key, monkeypatch
):
    """Another process can save a post right after the first snapshot on this loop."""
    post = make_posts(member_key, 1, created_at=1000)[0]
    snapshot, latest_seq = store.snapshot, store.latest_seq
    saved = threading.Event()

    def snapshot_then_post(filters, max_limit):
        result = snapshot(filters, max_limit)
        store.add_event(post)
        saved.set()
        return result

    def late_latest_seq():
        # Give the post time to land before the feed position is read.
        if threading.current_thread() is threading.main_thread():
            saved.wait(0.5)
        return latest_seq()

    monkeypatch.setattr(store, "snapshot", snapshot_then_post)
    monkeypatch.setattr(store, "latest_seq", late_latest_seq)

    async def run():
        socket = FakeSocket()
        socket.say("REQ", "feed", {"kinds": [1]})
        async with connected(relay, socket):
            await until(lambda: ["EVENT", "feed", post] in socket.got, 3)

    asyncio.run(run())


def test_closing_the_store_lets_started_writes_finish(settings, store, member_key):
    posts = make_posts(member_key, 2, created_at=1000)
    release = threading.Event()

    def slow_add():
        assert release.wait(5)
        store.add_event(posts[0])

    async def run():
        writes = [
            asyncio.ensure_future(store.write(slow_add)),
            asyncio.ensure_future(store.write(store.add_event, posts[1])),
        ]
        await asyncio.sleep(0.05)
        threading.Timer(0.3, release.set).start()
        store.close()  # one write is running and one is waiting behind it
        await asyncio.gather(*writes)

    asyncio.run(run())
    with closing(sqlite3.connect(settings.db_path)) as db:
        saved = {row[0] for row in db.execute("SELECT id FROM events")}
    assert saved >= {post["id"] for post in posts}
