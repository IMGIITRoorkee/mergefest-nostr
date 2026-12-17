"""The relay: what happens to each message a client sends over the WebSocket (NIP-01).

Client to relay:
    ["EVENT", <event>]                 publish this event
    ["REQ", <sub id>, <filter>, ...]   send me matching events, then keep sending new ones
    ["CLOSE", <sub id>]                stop that subscription

Relay to client:
    ["EVENT", <sub id>, <event>]       an event for one of your subscriptions
    ["EOSE", <sub id>]                 those were all the saved events; new ones follow
    ["OK", <event id>, <true|false>, <message>]   whether your EVENT was accepted
    ["CLOSED", <sub id>, <message>]    the relay ended your subscription
    ["NOTICE", <message>]              something a person should read
"""

import asyncio
import json
import time

from fastapi import WebSocket, WebSocketDisconnect

from .config import Settings
from .events import check_event
from .filters import check_filter, matches_any
from .store import Store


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

        problem = check_event(event, self.settings.max_future_seconds)
        if problem:
            await client.send("OK", event_id, False, f"invalid: {problem}")
            return
        # Anyone can read, but only members can post.
        if not self.store.member(event["pubkey"]):
            await client.send("OK", event_id, False, "restricted: only members can post here")
            return
        accepted, reason, inserted = self.accept_event(event)
        if not accepted:
            await client.send("OK", event_id, False, reason)
            return

        await client.send("OK", event_id, True, reason)
        if 20000 <= event["kind"] < 30000:
            await self.broadcast(event)
        elif inserted:
            await self.flush_notifications()

    def accept_event(self, event: dict) -> tuple[bool, str, bool]:
        """Apply the same event validation, membership and idempotent storage as EVENT."""
        problem = check_event(event, self.settings.max_future_seconds)
        if problem:
            return False, f"invalid: {problem}", False
        if not self.store.member(event["pubkey"]):
            return False, "restricted: only members can post here", False
        if not self.store.add_event(event):
            if self.store.has_event(event["id"]):
                return True, "duplicate: already have this event", False
            return False, "invalid: event has been superseded", False
        return True, "", True

    async def publish_scheduled(self, event: dict) -> bool:
        accepted, _, inserted = self.accept_event(event)
        if accepted:
            await self.flush_notifications()
        return accepted

    async def flush_notifications(self) -> None:
        """Deliver queued events; delivery is at least once, with possible repeats."""
        while True:
            claim = self.store.claim_notification(int(time.time()))
            if claim is None:
                return
            await self.broadcast_claimed_notification(claim)

    async def broadcast_claimed_notification(
        self, claim: dict, clock=time.time, renew_interval: float = 10.0
    ) -> bool:
        """Broadcast a claim and acknowledge only while its token still owns it."""
        event = json.loads(claim["raw"])
        delivery = asyncio.create_task(self.broadcast(event))
        while not delivery.done():
            try:
                await asyncio.wait_for(asyncio.shield(delivery), timeout=renew_interval)
            except TimeoutError:
                if not self.store.renew_notification(
                    event["id"], claim["claim_token"], int(clock()), 30
                ):
                    delivery.cancel()
                    return False
        try:
            delivery.result()
        except Exception:
            return False
        return self.store.acknowledge_notification(event["id"], claim["claim_token"])

    async def run_outbox(self, stop: asyncio.Event, clock=time.time, poll_seconds: float = 1.0):
        while not stop.is_set():
            claim = self.store.claim_notification(int(clock()))
            if claim is not None:
                await self.broadcast_claimed_notification(claim, clock)
                continue
            try:
                await asyncio.wait_for(stop.wait(), timeout=poll_seconds)
            except TimeoutError:
                pass

    async def on_req(self, client: Client, sub_id: object, filters: list) -> None:
        if not isinstance(sub_id, str) or not 1 <= len(sub_id) <= 64:
            await client.send("NOTICE", "error: subscription id must be 1 to 64 characters")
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
