"""Releases scheduled posts when they are due (issue #46).

Chaupal is the relay, so releasing a post means saving it here: Store.release_due() moves it
from the scheduled table into events and the feed in one transaction. Every process runs a
scheduler; the write lock lets only one of them release each post, and every process's feed
reader then sends it to its open subscriptions.

The clock is the host's, kept right by NTP. Tests pass their own.
"""

import asyncio
import logging
import time
from collections.abc import Callable

from .relay import Relay
from .store import Store

log = logging.getLogger(__name__)


class Scheduler:
    def __init__(
        self,
        store: Store,
        relay: Relay,
        clock: Callable[[], float] = time.time,
        poll_seconds: float = 1.0,
    ):
        self.store = store
        self.relay = relay
        self.clock = clock
        self.poll_seconds = poll_seconds

    async def run_once(self) -> int:
        """Release every post that is due now. Return how many went out."""
        count = 0
        while True:
            released = self.store.release_due(int(self.clock()))
            count += len(released)
            if not released:
                break
            # This process's feed reader sends them now; other processes poll the feed.
            self.relay.wake()
            await asyncio.sleep(0)
        return count

    async def run(self, stop: asyncio.Event) -> None:
        """Release posts every poll_seconds until `stop` is set."""
        while not stop.is_set():
            try:
                await self.run_once()
            except Exception:
                # Most likely the database was busy for too long. Whatever wasn't committed
                # is still waiting, so the next pass tries it again.
                log.exception("couldn't release scheduled posts")
            try:
                await asyncio.wait_for(stop.wait(), self.poll_seconds)
            except asyncio.TimeoutError:
                pass
