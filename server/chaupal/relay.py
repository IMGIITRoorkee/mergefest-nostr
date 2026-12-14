"""The relay: what happens to each message a client sends over the WebSocket (NIP-01).

Client to relay:
    ["EVENT", <event>]                 save this event and pass it on
    ["REQ", <sub id>, <filter>, ...]   send me matching events, then keep sending new ones
    ["CLOSE", <sub id>]                stop that subscription

Relay to client:
    ["EVENT", <sub id>, <event>]       an event for one of your subscriptions
    ["EOSE", <sub id>]                 those were all the saved events; new ones follow
    ["OK", <event id>, <true|false>, <message>]   whether your EVENT was saved
    ["CLOSED", <sub id>, <message>]    the relay ended your subscription
    ["NOTICE", <message>]              something a person should read
"""

import json
import time
from collections import Counter, deque
from collections.abc import Callable, Hashable

from fastapi import WebSocket, WebSocketDisconnect

from .config import Settings
from .events import check_event
from .filters import check_filter, matches_any
from .store import Store

MAX_SUBSCRIPTIONS = 20
MAX_FILTERS = 10


class RateLimiter:
    """Allows each key `limit` events in any 60 seconds (a sliding window)."""

    def __init__(self, limit: int, clock: Callable[[], float] = time.monotonic):
        self.limit = limit
        self.clock = clock
        # Everything recorded in the last minute, oldest first, and how many each key has.
        self.recent: deque[tuple[float, Hashable]] = deque()
        self.counts: Counter[Hashable] = Counter()

    def is_full(self, key: Hashable) -> bool:
        minute_ago = self.clock() - 60
        while self.recent and self.recent[0][0] <= minute_ago:
            _, expired = self.recent.popleft()
            self.counts[expired] -= 1
            if not self.counts[expired]:
                del self.counts[expired]
        return self.counts[key] >= self.limit

    def record(self, key: Hashable) -> None:
        self.recent.append((self.clock(), key))
        self.counts[key] += 1


class Client:
    def __init__(self, websocket: WebSocket):
        self.websocket = websocket
        # Subscription id -> the filters it asked for.
        self.subscriptions: dict[str, list[dict]] = {}

    async def send(self, *message) -> None:
        await self.websocket.send_text(json.dumps(list(message), ensure_ascii=False))


class Relay:
    def __init__(self, store: Store, settings: Settings):
        self.store = store
        self.settings = settings
        self.clients: set[Client] = set()
        # Counts events for each connection (by Client) and each author (by pubkey).
        self.rate_limiter = RateLimiter(settings.max_events_per_minute)

    async def serve(self, websocket: WebSocket) -> None:
        await websocket.accept()
        client = Client(websocket)
        self.clients.add(client)
        try:
            while True:
                message = await websocket.receive()
                if message["type"] == "websocket.disconnect":
                    break
                if message.get("text") is None:
                    await client.send("NOTICE", "error: send text messages, not binary")
                    continue
                await self.handle(client, message["text"])
        except WebSocketDisconnect:
            pass
        finally:
            self.clients.discard(client)

    async def handle(self, client: Client, text: str) -> None:
        if len(text.encode("utf-8")) > self.settings.max_message_bytes:
            await client.send("NOTICE", "error: message is too big")
            return
        try:
            message = json.loads(text)
        except ValueError:
            await client.send("NOTICE", "error: message is not JSON")
            return
        if not isinstance(message, list) or not message or not isinstance(message[0], str):
            await client.send("NOTICE", 'error: message must be a JSON array like ["REQ", ...]')
            return

        kind = message[0]
        if kind == "EVENT" and len(message) == 2:
            await self.on_event(client, message[1])
        elif kind == "REQ" and len(message) >= 3:
            await self.on_req(client, message[1], message[2:])
        elif kind == "CLOSE" and len(message) == 2:
            client.subscriptions.pop(message[1], None)
        else:
            await client.send("NOTICE", f"error: can't handle this {kind} message")

    async def on_event(self, client: Client, event: object) -> None:
        event_id = event.get("id", "") if isinstance(event, dict) else ""
        if not isinstance(event_id, str):
            event_id = ""

        # Counted before the signature check, so invalid events use up the limit too.
        if self.rate_limiter.is_full(client):
            await client.send(
                "OK", event_id, False, "rate-limited: too many events from this connection"
            )
            return
        self.rate_limiter.record(client)

        problem = check_event(event, self.settings.max_future_seconds)
        if problem:
            await client.send("OK", event_id, False, f"invalid: {problem}")
            return
        # Anyone can read, but only members can post.
        if not self.store.member(event["pubkey"]):
            await client.send("OK", event_id, False, "restricted: only members can post here")
            return
        if self.rate_limiter.is_full(event["pubkey"]):
            await client.send("OK", event_id, False, "rate-limited: too many events from this key")
            return
        if not self.store.add_event(event):
            await client.send("OK", event_id, True, "duplicate: already have this event")
            return
        # Only new events count, or anyone could use up a key's limit by resending its old ones.
        self.rate_limiter.record(event["pubkey"])

        await client.send("OK", event_id, True, "")
        await self.broadcast(event)

    async def on_req(self, client: Client, sub_id: object, filters: list) -> None:
        if not isinstance(sub_id, str) or not 1 <= len(sub_id) <= 64:
            await client.send("NOTICE", "error: subscription id must be 1 to 64 characters")
            return
        if len(filters) > MAX_FILTERS:
            await client.send(
                "CLOSED", sub_id, f"error: at most {MAX_FILTERS} filters per subscription"
            )
            return
        if sub_id not in client.subscriptions and len(client.subscriptions) >= MAX_SUBSCRIPTIONS:
            await client.send(
                "CLOSED", sub_id, f"error: at most {MAX_SUBSCRIPTIONS} open subscriptions"
            )
            return
        for filter_ in filters:
            problem = check_filter(filter_)
            if problem:
                await client.send("CLOSED", sub_id, f"invalid: {problem}")
                return

        # A REQ with an id that's already open replaces the old one.
        client.subscriptions[sub_id] = filters
        for event in self.store.query(filters, self.settings.max_limit):
            await client.send("EVENT", sub_id, event)
        await client.send("EOSE", sub_id)

    async def broadcast(self, event: dict) -> None:
        """Send a new event to every open subscription it matches."""
        for client in list(self.clients):
            for sub_id, filters in list(client.subscriptions.items()):
                if matches_any(filters, event):
                    try:
                        await client.send("EVENT", sub_id, event)
                    except Exception:
                        # That client has gone. serve() will tidy it up. Whatever went wrong,
                        # it mustn't stop the event reaching everyone else.
                        break
