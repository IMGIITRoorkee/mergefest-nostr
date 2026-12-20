"""Events and hides that come through the feed from other processes (#37).

`other` is a second Store on the same database: what another relay process would use.
"""

import asyncio

import pytest
from test_relay_queue import FakeSocket, connected, until

from chaupal import relay as relay_module
from chaupal.events import sign_event
from chaupal.relay import Relay
from chaupal.store import Store


@pytest.fixture
def relay(store, settings):
    return Relay(store, settings)


@pytest.fixture
def other(settings, store):
    other = Store(settings.db_path)
    yield other
    other.close()


def events(socket, sub_id):
    return [m[2] for m in socket.got if m[0] == "EVENT" and m[1] == sub_id]


def test_events_saved_by_another_process_reach_subscribers_once(relay, other, member_key):
    posts = [sign_event(member_key, 1, f"post {i}") for i in range(20)]

    async def run():
        reader = FakeSocket()
        async with connected(relay, reader):
            reader.say("REQ", "all", {"kinds": [1]})
            await until(lambda: ["EOSE", "all"] in reader.got)
            for post in posts:
                assert other.add_event(post)  # nobody wakes this process: it has to notice
            await until(lambda: len(events(reader, "all")) == len(posts))
            await asyncio.sleep(0.2)
        assert events(reader, "all") == posts

    asyncio.run(run())


def test_own_ok_comes_before_own_event(relay, member_key):
    post = sign_event(member_key, 1, "hello")

    async def run():
        poster = FakeSocket()
        async with connected(relay, poster):
            poster.say("REQ", "all", {"kinds": [1]})
            await until(lambda: ["EOSE", "all"] in poster.got)
            poster.say("EVENT", post)
            await until(lambda: ["EVENT", "all", post] in poster.got)
        assert poster.got[1:] == [["OK", post["id"], True, ""], ["EVENT", "all", post]]

    asyncio.run(run())


def test_a_hide_in_another_process_reaches_feeds_here(relay, store, other, member_key):
    post = sign_event(member_key, 1, "hello")
    store.add_event(post)
    feed = "chaupal-feed:1"

    async def run():
        reader = FakeSocket()
        async with connected(relay, reader):
            reader.say("REQ", feed, {"kinds": [1]})
            await until(lambda: ["EOSE", feed] in reader.got)
            assert other.set_hidden(post["id"], True)
            await until(lambda: reader.got[-1][0] == "VISIBILITY")
        first, last = reader.got[0], reader.got[-1]
        assert first[0] == last[0] == "VISIBILITY"
        assert first[2] != last[2] == store.visibility_version()

    asyncio.run(run())


def test_a_process_that_falls_behind_disconnects_its_clients(
    relay, store, other, member_key, monkeypatch
):
    # Only look at the feed when woken, so this process can't keep up on its own.
    monkeypatch.setattr(relay_module, "FEED_POLL_SECONDS", 60)
    missed = [sign_event(member_key, 1, f"missed {i}") for i in range(3)]

    async def run():
        reader = FakeSocket()
        async with connected(relay, reader) as serving:
            reader.say("REQ", "all", {"kinds": [1]})
            await until(lambda: ["EOSE", "all"] in reader.got)
            for post in missed:
                other.add_event(post)
            other.prune_feed(keep_seconds=-1)  # gone before this process read them
            relay.wake()
            await asyncio.wait_for(asyncio.gather(*serving), 5)
        assert reader.got[-1] == ["NOTICE", "error: the relay fell behind, reconnect to catch up"]
        assert reader.closed_with == 1013
        assert events(reader, "all") == []

        # Nothing was skipped: reconnecting loads them as saved events.
        again = FakeSocket()
        async with connected(relay, again):
            again.say("REQ", "all", {"kinds": [1]})
            await until(lambda: ["EOSE", "all"] in again.got)
        assert sorted(e["id"] for e in events(again, "all")) == sorted(p["id"] for p in missed)

    asyncio.run(run())
