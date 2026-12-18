import asyncio

from fastapi.testclient import TestClient

from chaupal.events import sign_event
from chaupal.relay import ScheduledPublishRetry
from chaupal.scheduler import Scheduler


class Clock:
    def __init__(self, value):
        self.value = value

    def __call__(self):
        return self.value


class BroadcastRelay:
    def __init__(self, store):
        self.store = store
        self.broadcasts = []

    async def publish_scheduled(self, event):
        if not self.store.member(event["pubkey"]):
            return False
        inserted = self.store.add_event(event)
        if inserted:
            self.broadcasts.append(event["id"])
        return True


def schedule(store, event, publish_at=2000):
    store.schedule_event(event, publish_at, 1000, 20)


def test_scheduler_does_not_publish_early_then_publishes_due(store, member_key):
    event = sign_event(member_key, 1, "later", created_at=1000)
    schedule(store, event)
    clock = Clock(1999)
    relay = BroadcastRelay(store)
    scheduler = Scheduler(store, relay, clock)
    assert asyncio.run(scheduler.run_once()) is False
    assert not store.has_event(event["id"])
    clock.value = 2000
    assert asyncio.run(scheduler.run_once()) is True
    assert store.has_event(event["id"])
    assert relay.broadcasts == [event["id"]]


def test_two_workers_cannot_claim_same_schedule(store, member_key):
    event = sign_event(member_key, 1, "single claim", created_at=1000)
    schedule(store, event)
    first = store.claim_due_schedule(2000)
    second = store.claim_due_schedule(2000)
    assert first["id"] == event["id"]
    assert second is None


def test_cancel_before_claim_and_membership_revocation(store, new_key):
    secret = new_key()
    event = sign_event(secret, 1, "revoked", created_at=1000)
    store.add_member(event["pubkey"], "revokee")
    schedule(store, event)
    assert store.cancel_schedule(event["id"], event["pubkey"], 1500) == "cancelled"
    assert store.claim_due_schedule(2000) is None

    event2 = sign_event(secret, 1, "membership gone", created_at=1001)
    schedule(store, event2)
    store.remove_member("revokee")
    relay = BroadcastRelay(store)
    assert asyncio.run(Scheduler(store, relay, Clock(2000)).run_once())
    assert store.scheduled_for_author(event["pubkey"])[1]["status"] == "rejected"
    assert not store.has_event(event2["id"])


def test_recovery_retries_crash_after_insert_without_duplicate_or_broadcast(store, member_key):
    event = sign_event(member_key, 1, "crash", created_at=1000)
    schedule(store, event)
    claim = store.claim_due_schedule(2000)
    assert store.add_event(event)  # process died before schedule completion
    relay = BroadcastRelay(store)
    scheduler = Scheduler(store, relay, Clock(2001))
    assert store.recover_publishing_schedules(claim["lease_expires_at"]) == 1
    assert asyncio.run(scheduler.run_once())
    assert len(store.query([{"ids": [event["id"]]}], 10)) == 1
    assert relay.broadcasts == []
    assert store.scheduled_for_author(event["pubkey"])[0]["status"] == "published"


def test_transient_upstream_failure_retries_same_stored_schedule(store, member_key):
    event = sign_event(member_key, 1, "retry later", created_at=1000)
    schedule(store, event)

    class RetryRelay:
        async def publish_scheduled(self, attempted):
            assert attempted == event
            raise ScheduledPublishRetry("network unavailable")

    clock = Clock(2000)
    scheduler = Scheduler(store, RetryRelay(), clock)
    assert asyncio.run(scheduler.run_once())
    row = store.db.execute("SELECT * FROM scheduled_events WHERE id=?", (event["id"],)).fetchone()
    assert row["status"] == "pending"
    assert row["attempts"] == 1
    assert row["retry_at"] == 2005
    assert store.claim_due_schedule(2004) is None
    retried = store.claim_due_schedule(2005)
    assert retried["id"] == event["id"]
    assert retried["raw"] == row["raw"]


def test_unexpected_publisher_error_does_not_stop_scheduler(store, member_key):
    event = sign_event(member_key, 1, "unexpected exception", created_at=1000)
    schedule(store, event)

    class BrokenRelay:
        async def publish_scheduled(self, _event):
            raise RuntimeError("unexpected client failure")

    scheduler = Scheduler(store, BrokenRelay(), Clock(2000))
    assert asyncio.run(scheduler.run_once())
    row = store.db.execute(
        "SELECT status, attempts FROM scheduled_events WHERE id=?", (event["id"],)
    ).fetchone()
    assert (row["status"], row["attempts"]) == ("pending", 1)


def test_app_lifespan_starts_and_stops_worker(tmp_path):
    from chaupal.app import create_app
    from chaupal.config import Settings

    app = create_app(Settings(db_path=str(tmp_path / "life.db")))
    with TestClient(app):
        assert app.state.scheduler._stopping.is_set() is False
    assert app.state.scheduler._stopping.is_set() is True
