import asyncio
import json

import pytest
from websockets.asyncio.server import serve

from chaupal.events import sign_event
from chaupal.relay import Relay, ScheduledPublishRetry


def test_publisher_forwards_exact_signed_event_and_accepts_matching_ok(store, settings, member_key):
    event = sign_event(member_key, 1, "exact signed payload", created_at=1000)
    received = []
    settings.scheduler_clock_synchronized = True

    async def run():
        async def handler(socket):
            received.append(json.loads(await socket.recv()))
            await socket.send(json.dumps(["OK", event["id"], True, "accepted"]))

        async with serve(handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            settings.upstream_relay_url = f"ws://127.0.0.1:{port}"
            assert await Relay(store, settings).publish_scheduled(event)

    asyncio.run(run())
    assert received == [["EVENT", event]]


def test_negative_ok_is_not_publication_success(store, settings, member_key):
    event = sign_event(member_key, 1, "rejected", created_at=1000)
    settings.scheduler_clock_synchronized = True

    async def run():
        async def handler(socket):
            await socket.recv()
            await socket.send(json.dumps(["OK", event["id"], False, "blocked: policy"]))

        async with serve(handler, "127.0.0.1", 0) as server:
            settings.upstream_relay_url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
            assert not await Relay(store, settings).publish_scheduled(event)

    asyncio.run(run())


def test_explicit_duplicate_ok_for_matching_event_is_recovery_success(store, settings, member_key):
    event = sign_event(member_key, 1, "retry after upstream acceptance", created_at=1000)
    settings.scheduler_clock_synchronized = True

    async def run():
        async def handler(socket):
            assert json.loads(await socket.recv()) == ["EVENT", event]
            await socket.send(json.dumps(["OK", event["id"], False, "duplicate: already have it"]))

        async with serve(handler, "127.0.0.1", 0) as server:
            settings.upstream_relay_url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
            assert await Relay(store, settings).publish_scheduled(event)

    asyncio.run(run())


@pytest.mark.parametrize(
    "reason", ["blocked: policy", "duplicate:", "duplicate", "invalid: bad sig"]
)
def test_only_explicit_nonempty_duplicate_reason_is_recovery_success(
    store, settings, member_key, reason
):
    event = sign_event(member_key, 1, "non duplicate rejection", created_at=1000)
    settings.scheduler_clock_synchronized = True

    async def run():
        async def handler(socket):
            await socket.recv()
            await socket.send(json.dumps(["OK", event["id"], False, reason]))

        async with serve(handler, "127.0.0.1", 0) as server:
            settings.upstream_relay_url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
            result = await Relay(store, settings).publish_scheduled(event)
            assert result is False

    asyncio.run(run())


def test_retry_sends_identical_event_id_and_signed_payload(store, settings, member_key):
    event = sign_event(member_key, 1, "retry identity", created_at=1000)
    received = []
    settings.scheduler_clock_synchronized = True

    async def run():
        async def handler(socket):
            received.append(json.loads(await socket.recv()))
            await socket.send(json.dumps(["OK", event["id"], True, "duplicate: already have it"]))

        async with serve(handler, "127.0.0.1", 0) as server:
            settings.upstream_relay_url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
            relay = Relay(store, settings)
            assert await relay.publish_scheduled(event)
            assert await relay.publish_scheduled(event)

    asyncio.run(run())
    assert received == [["EVENT", event], ["EVENT", event]]
    assert received[0][1]["id"] == received[1][1]["id"] == event["id"]


@pytest.mark.parametrize(
    "response",
    [
        ["OK", "0" * 64, True, "wrong event"],
        ["EVENT", "unexpected"],
        ["OK", "bad", "yes", "malformed"],
    ],
)
def test_malformed_or_mismatched_response_is_retryable(store, settings, member_key, response):
    event = sign_event(member_key, 1, "bad response", created_at=1000)
    settings.scheduler_clock_synchronized = True

    async def run():
        async def handler(socket):
            await socket.recv()
            await socket.send(json.dumps(response))

        async with serve(handler, "127.0.0.1", 0) as server:
            settings.upstream_relay_url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
            with pytest.raises(ScheduledPublishRetry):
                await Relay(store, settings).publish_scheduled(event)

    asyncio.run(run())


def test_timeout_is_retryable_and_missing_or_insecure_url_fails_closed(store, settings, member_key):
    event = sign_event(member_key, 1, "timeout", created_at=1000)
    settings.scheduler_clock_synchronized = True
    settings.upstream_relay_url = None

    async def run():
        with pytest.raises(ScheduledPublishRetry, match="CHAUPAL_UPSTREAM_RELAY_URL"):
            await Relay(store, settings).publish_scheduled(event)

        settings.upstream_relay_url = "ws://example.invalid"
        with pytest.raises(ScheduledPublishRetry, match="loopback"):
            await Relay(store, settings).publish_scheduled(event)

        async def handler(socket):
            await socket.recv()

        async with serve(handler, "127.0.0.1", 0) as server:
            settings.upstream_relay_url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
            settings.upstream_relay_timeout_seconds = 0.01
            with pytest.raises(ScheduledPublishRetry):
                await Relay(store, settings).publish_scheduled(event)

    asyncio.run(run())


def test_publisher_fails_closed_without_clock_sync_attestation(store, settings, member_key):
    event = sign_event(member_key, 1, "clock guard", created_at=1000)
    settings.scheduler_clock_synchronized = False
    settings.upstream_relay_url = "wss://relay.example"

    async def run():
        with pytest.raises(ScheduledPublishRetry, match="clock synchronization"):
            await Relay(store, settings).publish_scheduled(event)

    asyncio.run(run())
