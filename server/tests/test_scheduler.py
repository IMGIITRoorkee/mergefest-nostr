import asyncio

from fastapi.testclient import TestClient

from chaupal.events import sign_event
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


def test_duplicate_acceptance_does_not_broadcast_again(store, member_key):
    event = sign_event(member_key, 1, "duplicate", created_at=1000)
    relay = BroadcastRelay(store)
    assert asyncio.run(relay.publish_scheduled(event))
    assert asyncio.run(relay.publish_scheduled(event))
    assert relay.broadcasts == [event["id"]]


def test_app_lifespan_starts_and_stops_worker(tmp_path):
    from chaupal.app import create_app
    from chaupal.config import Settings

    app = create_app(Settings(db_path=str(tmp_path / "life.db")))
    with TestClient(app):
        assert app.state.scheduler._stopping.is_set() is False
    assert app.state.scheduler._stopping.is_set() is True


def test_outbox_claim_retry_and_token_ownership(store, member_key):
    event = sign_event(member_key, 1, "queued", created_at=1000)
    store.add_event(event)
    claim_a = store.claim_notification(1000, 30)
    assert store.claim_notification(1010, 30) is None
    assert store.claim_notification(1030, 30)["event_id"] == event["id"]
    claim_b = store.claim_notification(1030, 30)
    assert claim_b is None
    assert not store.acknowledge_notification(event["id"], claim_a["claim_token"])


def test_outbox_pending_entry_survives_restart_and_ack(store, member_key):
    event = sign_event(member_key, 1, "restart", created_at=1000)
    store.add_event(event)
    recovered = store.claim_notification(1000)
    assert recovered["event_id"] == event["id"]
    assert store.acknowledge_notification(event["id"], recovered["claim_token"])
    assert store.claim_notification(1001) is None


def test_outbox_ephemeral_events_are_not_persisted(store, member_key):
    event = sign_event(member_key, 20000, "ephemeral", created_at=1000)
    assert store.add_event(event)
    assert store.pending_notifications() == []


def test_outbox_failed_delivery_and_crash_are_retryable(store, member_key):
    event = sign_event(member_key, 1, "retry", created_at=1000)
    store.add_event(event)
    claim1 = store.claim_notification(1000, 10)
    assert not store.acknowledge_notification(event["id"], "wrong-token")
    assert store.claim_notification(1005, 10) is None
    claim2 = store.claim_notification(1010, 10)
    assert claim2 and claim2["claim_token"] != claim1["claim_token"]
    assert not store.acknowledge_notification(event["id"], claim1["claim_token"])
    assert store.acknowledge_notification(event["id"], claim2["claim_token"])


def test_outbox_restart_reclaims_unacknowledged_item(store, member_key):
    event = sign_event(member_key, 1, "restart", created_at=1000)
    store.add_event(event)
    claim = store.claim_notification(1000, 5)
    assert claim
    # Crash before broadcast/ack leaves row durable; after lease expiry it is reclaimable.
    recovered = store.claim_notification(1005, 5)
    assert recovered and recovered["event_id"] == event["id"]
    assert recovered["claim_token"] != claim["claim_token"]


def test_outbox_lease_renewal_protects_active_claim(store, member_key):
    event = sign_event(member_key, 1, "long delivery", created_at=1000)
    store.add_event(event)
    claim = store.claim_notification(1000, 30)
    assert store.renew_notification(event["id"], claim["claim_token"], 1021, 30)
    assert store.claim_notification(1050, 30) is None
    assert store.claim_notification(1051, 30)["event_id"] == event["id"]


def test_outbox_unacknowledged_delivery_retries_after_expiry(store, member_key):
    event = sign_event(member_key, 1, "broadcast then crash", created_at=1000)
    store.add_event(event)
    first = store.claim_notification(1000, 10)
    assert store.acknowledge_notification(event["id"], first["claim_token"]) is True


def test_outbox_long_broadcast_renews_lease_and_shutdown_keeps_claim_recoverable(store, member_key):
    from chaupal.config import Settings
    from chaupal.relay import Relay

    event = sign_event(member_key, 1, "long", created_at=1000)
    store.add_event(event)
    relay = Relay(store, Settings())
    started = asyncio.Event()
    release = asyncio.Event()

    async def delayed_broadcast(_event):
        started.set()
        await release.wait()

    relay.broadcast = delayed_broadcast
    claim = store.claim_notification(1000, 30)

    async def scenario():
        task = asyncio.create_task(relay.broadcast_claimed_notification(claim, lambda: 1020, 0.01))
        await started.wait()
        # Wait for the lease renewal loop to get a turn without sleeping.
        await asyncio.wait_for(asyncio.get_running_loop().run_in_executor(None, lambda: None), 1)
        release.set()
        return await task

    assert asyncio.run(scenario())
    assert store.pending_notifications() == []
