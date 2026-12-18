"""Persistent scheduled-event worker. The clock and single processing pass are injectable."""

import asyncio
import json
import logging
import time
from collections.abc import Callable

from .relay import Relay, ScheduledPublishRetry
from .store import Store

logger = logging.getLogger(__name__)


class Scheduler:
    def __init__(
        self,
        store: Store,
        relay: Relay,
        clock: Callable[[], float] = time.time,
        lease_seconds: int = 30,
        renew_interval: float = 10.0,
    ):
        self.store = store
        self.relay = relay
        self.clock = clock
        self.lease_seconds = lease_seconds
        self.renew_interval = renew_interval
        self._stopping = asyncio.Event()

    async def run_once(self) -> bool:
        """Process one due item; return False when there is no due work."""
        now = int(self.clock())
        claimed = self.store.claim_due_schedule(now, self.lease_seconds)
        if claimed is None:
            return False
        event_id = claimed["id"]
        token = claimed["claim_token"]
        event = json.loads(claimed["raw"])
        if not self.store.member(claimed["pubkey"]):
            self.store.finish_schedule(event_id, "rejected", now, token)
            return True
        operation = asyncio.create_task(self.relay.publish_scheduled(event))
        while not operation.done():
            try:
                await asyncio.wait_for(asyncio.shield(operation), timeout=self.renew_interval)
            except ScheduledPublishRetry as error:
                logger.warning("scheduled publish retryable event_id=%s reason=%s", event_id, error)
                self.store.retry_schedule_claim(event_id, token, int(self.clock()))
                return True
            except TimeoutError:
                if not self.store.renew_schedule_claim(
                    event_id, token, int(self.clock()), self.lease_seconds
                ):
                    operation.cancel()
                    return True
            except Exception:
                logger.exception("scheduled publisher failed event_id=%s; retrying", event_id)
                self.store.retry_schedule_claim(event_id, token, int(self.clock()))
                return True
        try:
            accepted = operation.result()
        except ScheduledPublishRetry as error:
            logger.warning("scheduled publish retryable event_id=%s reason=%s", event_id, error)
            self.store.retry_schedule_claim(event_id, token, int(self.clock()))
            return True
        except Exception:
            logger.exception("scheduled publisher failed event_id=%s; retrying", event_id)
            self.store.retry_schedule_claim(event_id, token, int(self.clock()))
            return True
        if accepted:
            self.store.finish_schedule(event_id, "published", now, token)
        else:
            # Invalid/superseded events are terminal. Membership revocation is checked
            # separately above and remains rejected permanently.
            self.store.finish_schedule(event_id, "rejected", now, token)
        return True

    async def run(self, poll_seconds: float = 1.0) -> None:
        self.store.recover_publishing_schedules(int(self.clock()))
        while not self._stopping.is_set():
            self.store.recover_publishing_schedules(int(self.clock()))
            while await self.run_once():
                pass
            try:
                await asyncio.wait_for(self._stopping.wait(), timeout=poll_seconds)
            except TimeoutError:
                pass

    def stop(self) -> None:
        self._stopping.set()
