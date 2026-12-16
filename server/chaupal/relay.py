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

import json
import logging
import secrets

from fastapi import WebSocket, WebSocketDisconnect

from .calendar import CALENDAR_KINDS
from .config import Settings
from .events import check_event, is_text
from .filters import check_filter, matches_any
from .store import REPORT_KIND, Store

# Only the web feed opts into this extension. Other Nostr subscriptions are unchanged.
FEED_PREFIX = "chaupal-feed:"

log = logging.getLogger(__name__)


class Client:
    def __init__(self, websocket: WebSocket):
        self.websocket = websocket
        # Subscription id -> the filters it asked for.
        self.subscriptions: dict[str, list[dict]] = {}

    async def send(self, *message) -> None:
        text = json.dumps(list(message), ensure_ascii=False)
        if not is_text(text):
            # Something echoed back half of an emoji. As \\u escapes it's still valid JSON,
            # and it can be sent, so the client gets its answer instead of a closed socket.
            text = json.dumps(list(message))
        await self.websocket.send_text(text)


class Relay:
    def __init__(self, store: Store, settings: Settings):
        self.store = store
        self.settings = settings
        self.clients: set[Client] = set()
        self.visibility_version = secrets.token_hex(16)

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
                try:
                    await self.handle(client, message["text"])
                except WebSocketDisconnect:
                    raise
                except Exception:
                    # A message no check caught. Log it for us, keep the connection and its
                    # other subscriptions open, and don't tell the client what went wrong.
                    log.exception("unexpected error handling a relay message")
                    await client.send("NOTICE", "error: could not handle that message")
        except WebSocketDisconnect:
            pass
        finally:
            self.clients.discard(client)

    async def handle(self, client: Client, text: str) -> None:
        # "surrogatepass" so text that isn't valid UTF-8 is still measured instead of failing.
        if len(text.encode("utf-8", "surrogatepass")) > self.settings.max_message_bytes:
            await client.send("NOTICE", "error: message is too big")
            return
        try:
            message = json.loads(text)
        except ValueError:
            await client.send("NOTICE", "error: message is not JSON")
            return
        except RecursionError:
            # Thousands of nested brackets go deeper than Python will follow.
            await client.send("NOTICE", "error: message is nested too deeply")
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
            if not isinstance(message[1], str):
                await client.send("NOTICE", "error: subscription id must be a string")
                return
            client.subscriptions.pop(message[1], None)
        else:
            # Only echo the type back if it's short; it's whatever the client sent.
            name = kind if len(kind) <= 16 else kind[:16] + "…"
            await client.send("NOTICE", f"error: can't handle this {name} message")

    async def on_event(self, client: Client, event: object) -> None:
        event_id = event.get("id", "") if isinstance(event, dict) else ""
        if not is_text(event_id) or len(event_id) > 64:
            event_id = ""

        problem = check_event(event, self.settings.max_future_seconds)
        if problem:
            await client.send("OK", event_id, False, f"invalid: {problem}")
            return
            # Anyone can read, but only members can post.
        member = self.store.member(event["pubkey"])
        if not member:
            await client.send("OK", event_id, False, "restricted: only members can post here")
            return
        if event["kind"] in CALENDAR_KINDS and member["role"] not in (
            "club",
            "bhawan",
            "department",
        ):
            await client.send(
                "OK",
                event_id,
                False,
                "restricted: only clubs, bhawans, and departments can post calendar events",
            )
            return
        if not self.store.add_event(event):
            if self.store.has_event(event_id):
                await client.send("OK", event_id, True, "duplicate: already have this event")
            else:
                await client.send("OK", event_id, False, "invalid: event has been superseded")
            return

        await client.send("OK", event_id, True, "")
        if event["kind"] != REPORT_KIND:
            await self.broadcast(event)

    async def on_req(self, client: Client, sub_id: object, filters: list) -> None:
        if not is_text(sub_id) or not 1 <= len(sub_id) <= 64:
            await client.send("NOTICE", "error: subscription id must be 1 to 64 characters")
            return
        for filter_ in filters:
            problem = check_filter(filter_)
            if problem:
                await client.send("CLOSED", sub_id, f"invalid: {problem}")
                return

        # A REQ with an id that's already open replaces the old one.
        client.subscriptions[sub_id] = filters
        if sub_id.startswith(FEED_PREFIX):
            # A reconnect may have missed a hide or unhide while offline.
            await client.send("VISIBILITY", sub_id, self.visibility_version)
        for event in self.store.query(filters, self.settings.max_limit):
            # A moderator may have hidden a result while the previous send awaited I/O.
            if event["kind"] != 1 or not self.store.is_hidden(event["id"]):
                await client.send("EVENT", sub_id, event)
        await client.send("EOSE", sub_id)

    async def visibility_changed(self) -> None:
        """Invalidate cached feeds without sending post IDs or report details."""
        self.visibility_version = secrets.token_hex(16)
        for client in list(self.clients):
            for sub_id in list(client.subscriptions):
                if sub_id.startswith(FEED_PREFIX):
                    try:
                        await client.send("VISIBILITY", sub_id, self.visibility_version)
                    except (WebSocketDisconnect, RuntimeError, OSError):
                        # A socket closed while we were notifying the other feeds.
                        break

    async def broadcast(self, event: dict) -> None:
        """Send a new event to every open subscription it matches."""
        for client in list(self.clients):
            for sub_id, filters in list(client.subscriptions.items()):
                if matches_any(filters, event):
                    if event["kind"] == 1 and self.store.is_hidden(event["id"]):
                        return
                    try:
                        await client.send("EVENT", sub_id, event)
                    except Exception:
                        # That client has gone. serve() will tidy it up. Whatever went wrong,
                        # it mustn't stop the event reaching everyone else.
                        break
