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
import secrets
import time
from collections.abc import Callable
from contextlib import suppress

from fastapi import WebSocket

from .calendar import CALENDAR_KINDS
from .config import Settings
from .events import check_event
from .filters import check_filter, matches_any
from .store import REPORT_KIND, Store

# Only the web feed opts into this extension. Other Nostr subscriptions are unchanged.
FEED_PREFIX = "chaupal-feed:"

# A client is dropped if sending it one message takes longer than this. It's also how often that is
# checked, so it can take up to twice as long.
STUCK_SECONDS = 30
# How long a client that is being dropped gets to take the NOTICE, and then the close.
GOODBYE_SECONDS = 1


def to_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False)


class Client:
    """One connection, and the queue of messages waiting to be sent to it.

    Only write() sends, so messages go out in the order they were queued. They come in two sorts:

    - Answers to the client's own messages: OK, NOTICE, CLOSED, EOSE and saved events. These are
      never a reason to drop it. When `max_queue` of them are waiting, the relay stops working on
      this client's requests until there is room again (see `room`).
    - Live events, which come whenever somebody posts. They can't wait for room, because that
      would hold up everyone else, so a client with more than `max_queue` waiting is dropped.
      Those that arrive while it is loading saved events don't count.
    """

    def __init__(self, websocket: WebSocket, max_queue: int):
        self.websocket = websocket
        self.max_queue = max_queue
        # Subscription id -> the filters it asked for.
        self.subscriptions: dict[str, list[dict]] = {}

        # Each message, and what to call once it is sent.
        self.queue: asyncio.Queue[tuple[str, Callable[[], None] | None]] = asyncio.Queue()
        self.answers_waiting = 0
        self.live_waiting = 0
        # Set while there is room for another answer.
        self.room = asyncio.Event()
        self.room.set()

        # REQs whose EOSE hasn't been sent yet.
        self.loads = 0
        # The subscription whose saved events are being queued, and its live events, which have
        # to come after the EOSE.
        self.loading_sub: str | None = None
        self.held: list[str] = []

        # When the message being sent now was started, or None between messages.
        self.sending_since: float | None = None
        self.writer: asyncio.Task | None = None
        self.drop_reason: str | None = None

    def answer(self, *message) -> None:
        """Queue an answer. Wait for `room` first if one request can have many."""
        self._queue_answer(to_json(list(message)), self._answer_sent)

    def start_load(self, sub_id: str) -> None:
        self.loads += 1
        self.loading_sub = sub_id

    def finish_load(self, sub_id: str) -> None:
        """Queue the EOSE, and then the live events that were held back for it."""
        self._queue_answer(to_json(["EOSE", sub_id]), self._eose_sent)
        for text in self.held:
            self.queue.put_nowait((text, None))
        self.held = []
        self.loading_sub = None

    def live(self, sub_id: str, text: str) -> bool:
        """Queue a live event. Returns False if too many are waiting already."""
        if sub_id == self.loading_sub:
            self.held.append(text)
        elif self.loads:
            self.queue.put_nowait((text, None))
        elif self.live_waiting >= self.max_queue:
            return False
        else:
            self.live_waiting += 1
            self.queue.put_nowait((text, self._live_sent))
        return True

    async def write(self) -> None:
        """Send what is in the queue, one message at a time, until the client has gone."""
        while True:
            text, when_sent = await self.queue.get()
            self.sending_since = time.monotonic()
            try:
                await self.websocket.send_text(text)
            except Exception:
                # The client has gone. serve() tidies up.
                return
            self.sending_since = None
            if when_sent:
                when_sent()

    def is_stuck(self) -> bool:
        return (
            self.sending_since is not None
            and time.monotonic() - self.sending_since >= STUCK_SECONDS
        )

    def _queue_answer(self, text: str, when_sent: Callable[[], None]) -> None:
        self.queue.put_nowait((text, when_sent))
        self.answers_waiting += 1
        if self.answers_waiting >= self.max_queue:
            self.room.clear()

    def _answer_sent(self) -> None:
        self.answers_waiting -= 1
        if self.answers_waiting < self.max_queue:
            self.room.set()

    def _eose_sent(self) -> None:
        self._answer_sent()
        self.loads -= 1

    def _live_sent(self) -> None:
        self.live_waiting -= 1


class Relay:
    def __init__(self, store: Store, settings: Settings):
        self.store = store
        self.settings = settings
        self.clients: set[Client] = set()
        self.visibility_version = secrets.token_hex(16)
        # Held while an EVENT is handled, so that a burst of them is taken one at a time.
        self.posting = asyncio.Lock()

    async def serve(self, websocket: WebSocket) -> None:
        """Look after one connection until it ends. Its two tasks never outlive this call."""
        await websocket.accept()
        client = Client(websocket, self.settings.max_queue)
        reader = asyncio.create_task(self.read(client))
        client.writer = asyncio.create_task(client.write())
        tasks = (reader, client.writer)
        self.clients.add(client)
        try:
            # The reader ends when the client disconnects, the writer when it can't be sent to
            # any more or drop() stopped it.
            while not any(task.done() for task in tasks):
                await asyncio.wait(
                    tasks, timeout=STUCK_SECONDS, return_when=asyncio.FIRST_COMPLETED
                )
                if client.is_stuck():
                    self.drop(client, "error: you stopped reading, so you were disconnected")
        finally:
            self.clients.discard(client)
            for task in tasks:
                task.cancel()
            await asyncio.wait(tasks)

        if client.drop_reason:
            await self.say_goodbye(client)
        if not reader.cancelled():
            reader.result()  # Raises what went wrong in read(), if anything did.

    async def read(self, client: Client) -> None:
        """Handle the client's messages, one at a time, until it disconnects."""
        while True:
            message = await client.websocket.receive()
            if message["type"] == "websocket.disconnect":
                return
            # A client that doesn't read its answers doesn't get to ask for more.
            await client.room.wait()
            if message.get("text") is None:
                client.answer("NOTICE", "error: send text messages, not binary")
            else:
                await self.handle(client, message["text"])

    def drop(self, client: Client, reason: str) -> None:
        """Stop sending to a client. This never waits: serve() notices, and says goodbye."""
        self.clients.discard(client)
        client.drop_reason = reason
        client.writer.cancel()

    async def say_goodbye(self, client: Client) -> None:
        """Tell a dropped client why, and close. Its socket may be stuck, so don't wait long."""
        notice = to_json(["NOTICE", client.drop_reason])
        # If either fails, the client is too slow or already gone, and there's nothing more to do.
        with suppress(Exception):
            await asyncio.wait_for(client.websocket.send_text(notice), GOODBYE_SECONDS)
        with suppress(Exception):
            # 1013 means "try again later".
            await asyncio.wait_for(client.websocket.close(1013), GOODBYE_SECONDS)

    async def handle(self, client: Client, text: str) -> None:
        if len(text.encode("utf-8")) > self.settings.max_message_bytes:
            client.answer("NOTICE", "error: message is too big")
            return
        try:
            message = json.loads(text)
        except ValueError:
            client.answer("NOTICE", "error: message is not JSON")
            return
        if not isinstance(message, list) or not message or not isinstance(message[0], str):
            client.answer("NOTICE", 'error: message must be a JSON array like ["REQ", ...]')
            return

        kind = message[0]
        if kind == "EVENT" and len(message) == 2:
            async with self.posting:
                self.on_event(client, message[1])
                # Let the writers send it before the next one is taken. Without this, a burst
                # fills every queue before any writer has a turn, and healthy clients are dropped.
                await asyncio.sleep(0)
        elif kind == "REQ" and len(message) >= 3:
            await self.on_req(client, message[1], message[2:])
        elif kind == "CLOSE" and len(message) == 2:
            client.subscriptions.pop(message[1], None)
        else:
            client.answer("NOTICE", f"error: can't handle this {kind} message")

    def on_event(self, client: Client, event: object) -> None:
        event_id = event.get("id", "") if isinstance(event, dict) else ""
        if not isinstance(event_id, str):
            event_id = ""

        problem = check_event(event, self.settings.max_future_seconds)
        if problem:
            client.answer("OK", event_id, False, f"invalid: {problem}")
            return
        # Anyone can read, but only members can post.
        member = self.store.member(event["pubkey"])
        if not member:
            client.answer("OK", event_id, False, "restricted: only members can post here")
            return
        if event["kind"] in CALENDAR_KINDS and member["role"] not in (
            "club",
            "bhawan",
            "department",
        ):
            client.answer(
                "OK",
                event_id,
                False,
                "restricted: only clubs, bhawans, and departments can post calendar events",
            )
            return
        if not self.store.add_event(event):
            if self.store.has_event(event_id):
                client.answer("OK", event_id, True, "duplicate: already have this event")
            else:
                client.answer("OK", event_id, False, "invalid: event has been superseded")
            return

        # Nothing here may await between saving the event and broadcasting it. A REQ handled in
        # between would find the event saved, and then get it a second time as a live one.
        client.answer("OK", event_id, True, "")
        if event["kind"] != REPORT_KIND:
            self.broadcast(event)

    async def on_req(self, client: Client, sub_id: object, filters: list) -> None:
        if not isinstance(sub_id, str) or not 1 <= len(sub_id) <= 64:
            client.answer("NOTICE", "error: subscription id must be 1 to 64 characters")
            return
        for filter_ in filters:
            problem = check_filter(filter_)
            if problem:
                client.answer("CLOSED", sub_id, f"invalid: {problem}")
                return

        # A REQ with an id that's already open replaces the old one. Nothing may await between
        # subscribing and the query, so that each event is either saved or live, never both or
        # neither.
        client.subscriptions[sub_id] = filters
        client.start_load(sub_id)
        if sub_id.startswith(FEED_PREFIX):
            # A reconnect may have missed a hide or unhide while offline.
            client.answer("VISIBILITY", sub_id, self.visibility_version)
        for event in self.store.query(filters, self.settings.max_limit):
            await client.room.wait()
            # A moderator may have hidden a result while this waited for room.
            if event["kind"] != 1 or not self.store.is_hidden(event["id"]):
                client.answer("EVENT", sub_id, event)
        await client.room.wait()
        client.finish_load(sub_id)

    def visibility_changed(self) -> None:
        """Invalidate cached feeds without sending post IDs or report details."""
        self.visibility_version = secrets.token_hex(16)
        for client in self.clients:
            for sub_id in client.subscriptions:
                if sub_id.startswith(FEED_PREFIX):
                    message = ("VISIBILITY", sub_id, self.visibility_version)
                    if sub_id == client.loading_sub:
                        # The post that was hidden may be held back, and this has to follow it.
                        client.held.append(to_json(message))
                    else:
                        client.answer(*message)

    def broadcast(self, event: dict) -> None:
        """Queue a new event for every open subscription it matches.

        This isn't async on purpose: it can't wait for any client, so none can hold up the rest.
        """
        if event["kind"] == 1 and self.store.is_hidden(event["id"]):
            return
        event_json = to_json(event)
        for client in list(self.clients):
            for sub_id, filters in client.subscriptions.items():
                if matches_any(filters, event):
                    if not client.live(sub_id, f'["EVENT", {to_json(sub_id)}, {event_json}]'):
                        self.drop(client, "error: you read too slowly, so you were disconnected")
                        break
