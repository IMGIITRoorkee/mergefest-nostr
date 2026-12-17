"""Bounded NIP-77 sessions, separate from ordinary REQ subscriptions."""

import asyncio
import sqlite3
from binascii import unhexlify
from collections import deque
from dataclasses import dataclass

from .filters import check_filter
from .negentropy import FRAME_SIZE, VERSION, Negentropy
from .store import Store

MAX_SCAN = 100_000
MAX_SESSIONS = 8
MAX_PER_IP = 2
OPENS_PER_MINUTE = 6
MAX_ROUNDS = 512
IDLE_SECONDS = 30
SESSION_SECONDS = 300


@dataclass
class Session:
    sub_id: str
    ip: str
    deadline: float
    snapshot: Negentropy | None = None
    timer: asyncio.TimerHandle | None = None
    rounds: int = 0


class Sessions:
    def __init__(self, store: Store):
        self.store = store
        self.active: dict[object, Session] = {}
        self.starts: deque[tuple[float, str]] = deque()

    def close(self, client):
        session = self.active.pop(client, None)
        if session and session.timer:
            session.timer.cancel()

    def clear(self):
        for client in list(self.active):
            self.close(client)

    def _open(self, client, sub_id: str) -> Session:
        peer = client.websocket.client
        ip = peer.host if peer else "unknown"
        now = asyncio.get_running_loop().time()
        while self.starts and self.starts[0][0] <= now - 60:
            self.starts.popleft()
        if client in self.active or len(self.active) >= MAX_SESSIONS:
            raise ValueError("too many active sessions")
        if sum(s.ip == ip for s in self.active.values()) >= MAX_PER_IP:
            raise ValueError("too many sessions from this IP")
        if sum(host == ip for _, host in self.starts) >= OPENS_PER_MINUTE:
            raise ValueError("too many opens per minute")
        self.starts.append((now, ip))
        session = Session(sub_id, ip, now + SESSION_SECONDS)
        self.active[client] = session
        return session

    def _snapshot(self, filter_: dict) -> Negentropy:
        return Negentropy(self.store.negentropy_items(filter_, MAX_SCAN))

    async def handle(self, client, message: list) -> None:
        kind = message[0]
        sub_id = message[1] if len(message) > 1 else None
        if not isinstance(sub_id, str) or not 1 <= len(sub_id) <= 64:
            await client.send("NOTICE", "error: subscription id must be 1 to 64 characters")
            return
        session = self.active.get(client)
        if session and session.sub_id != sub_id:
            session = None
        if kind == "NEG-CLOSE":
            if session:
                self.close(client)
            return
        if kind == "NEG-OPEN" and session:
            self.close(client)
            session = None
        if kind == "NEG-MSG" and not session:
            await client.send("NEG-ERR", sub_id, "closed: no active session")
            return

        loop = asyncio.get_running_loop()
        try:
            if len(message) != (4 if kind == "NEG-OPEN" else 3):
                raise ValueError("invalid message")
            encoded = message[-1]
            if not isinstance(encoded, str) or not 0 < len(encoded) <= 2 * FRAME_SIZE:
                raise ValueError("invalid frame size")
            frame = unhexlify(encoded)
            if kind == "NEG-OPEN":
                problem = check_filter(message[2])
                if problem:
                    raise ValueError(problem)
                if frame[0] != VERSION:
                    response, _, _ = Negentropy([]).reconcile(frame)
                    await client.send("NEG-MSG", sub_id, response.hex())
                    return
                session = self._open(client, sub_id)
                session.snapshot = await asyncio.to_thread(self._snapshot, message[2])
                if self.active.get(client) is not session:
                    await client.send("NEG-ERR", sub_id, "closed: visibility changed")
                    return

            if (
                session.rounds >= MAX_ROUNDS
                or loop.time() >= session.deadline
                or (session.timer and loop.time() >= session.timer.when())
            ):
                self.close(client)
                await client.send("NEG-ERR", sub_id, "closed: session limit reached")
                return
            response, _, _ = session.snapshot.reconcile(frame)
            session.rounds += 1
            if session.timer:
                session.timer.cancel()
            expiry = min(session.deadline, loop.time() + IDLE_SECONDS)
            session.timer = loop.call_at(expiry, self.close, client)
            await client.send("NEG-MSG", sub_id, response.hex())
        except (ValueError, OverflowError, sqlite3.Error) as error:
            if session:
                self.close(client)
            reason = str(error) if isinstance(error, ValueError) else "filter cannot be processed"
            await client.send("NEG-ERR", sub_id, f"blocked: {reason}")
