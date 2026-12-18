"""Process-level scheduler crash and contention tests using one SQLite database."""

import asyncio
import multiprocessing

from chaupal.events import sign_event
from chaupal.scheduler import Scheduler
from chaupal.store import Store


class _Clock:
    def __init__(self, value):
        self.value = value

    def __call__(self):
        return self.value


class _AcceptRelay:
    async def publish_scheduled(self, _event):
        return True


class _AcceptedThenPauseRelay:
    def __init__(self, queue, gate):
        self.queue = queue
        self.gate = gate

    async def publish_scheduled(self, event):
        self.queue.put(("upstream-accepted", event["id"]))
        await asyncio.to_thread(self.gate.wait)
        return True


class _DuplicateAckRelay:
    """Models the explicit duplicate: OK result from the retry protocol test."""

    async def publish_scheduled(self, _event):
        return True


def _seed_schedule(path, event, publish_at=2000):
    store = Store(path)
    store.add_member(event["pubkey"], "scheduled-member")
    store.schedule_event(event, publish_at, 1000, 10)
    store.close()


def _claim_worker(path, now, barrier, queue):
    store = Store(path)
    barrier.wait(timeout=15)
    claim = store.claim_due_schedule(now, lease_seconds=5)
    queue.put(claim and (claim["id"], claim["claim_token"]))
    store.close()


def _claim_and_wait_worker(path, now, queue, gate):
    store = Store(path)
    claim = store.claim_due_schedule(now, lease_seconds=1)
    queue.put(("claimed", claim and claim["id"]))
    gate.wait(30)
    store.close()


def _paused_scheduler_worker(path, now, queue, gate):
    store = Store(path)
    scheduler = Scheduler(
        store,
        _AcceptedThenPauseRelay(queue, gate),
        clock=_Clock(now),
        lease_seconds=1,
        renew_interval=30,
    )
    asyncio.run(scheduler.run_once())
    store.close()


def _scheduler_worker(path, now, queue, gate):
    store = Store(path)
    scheduler = Scheduler(
        store,
        _AcceptedThenPauseRelay(queue, gate),
        clock=_Clock(now),
        lease_seconds=5,
        renew_interval=30,
    )
    asyncio.run(scheduler.run_once())
    queue.put(
        (
            "finished",
            store.scheduled_for_author(
                store.db.execute("SELECT pubkey FROM scheduled_events").fetchone()[0]
            )[0]["status"],
        )
    )
    store.close()


def _start_process(ctx, target, *args):
    process = ctx.Process(target=target, args=args)
    process.start()
    return process


def _join_ok(process):
    process.join(15)
    assert not process.is_alive()
    assert process.exitcode == 0


def test_two_processes_race_for_one_due_schedule(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    path = str(tmp_path / "claim-race.db")
    event = sign_event("11" * 32, 1, "process claim race", created_at=1000)
    _seed_schedule(path, event)
    barrier = ctx.Barrier(3)
    queue = ctx.Queue()
    workers = [_start_process(ctx, _claim_worker, path, 2000, barrier, queue) for _ in range(2)]
    barrier.wait(timeout=15)
    results = [queue.get(timeout=15), queue.get(timeout=15)]
    for worker in workers:
        _join_ok(worker)
    claims = [result for result in results if result is not None]
    assert len(claims) == 1
    assert claims[0][0] == event["id"]


def test_process_crash_after_claim_before_publish_recovers_expired_lease(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    path = str(tmp_path / "claim-crash.db")
    event = sign_event("22" * 32, 1, "crash before publish", created_at=1000)
    _seed_schedule(path, event)
    queue = ctx.Queue()
    gate = ctx.Event()
    worker = _start_process(ctx, _claim_and_wait_worker, path, 2000, queue, gate)
    assert queue.get(timeout=15) == ("claimed", event["id"])
    worker.terminate()
    worker.join(15)
    assert worker.exitcode is not None and worker.exitcode != 0

    store = Store(path)
    try:
        row = store.db.execute(
            "SELECT lease_expires_at FROM scheduled_events WHERE id=?", (event["id"],)
        ).fetchone()
        assert store.recover_publishing_schedules(row["lease_expires_at"]) == 1
        scheduler = Scheduler(store, _AcceptRelay(), _Clock(row["lease_expires_at"]))
        assert asyncio.run(scheduler.run_once())
        assert store.scheduled_for_author(event["pubkey"])[0]["status"] == "published"
        assert store.has_event(event["id"])
        assert len(store.feed_since(0)) == 1
    finally:
        store.close()


def test_crash_after_upstream_acceptance_recovers_duplicate_and_inserts_once(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    path = str(tmp_path / "accepted-before-completion.db")
    event = sign_event("33" * 32, 1, "crash after upstream accept", created_at=1000)
    _seed_schedule(path, event)
    queue = ctx.Queue()
    gate = ctx.Event()
    worker = _start_process(ctx, _paused_scheduler_worker, path, 2000, queue, gate)
    assert queue.get(timeout=15) == ("upstream-accepted", event["id"])
    worker.terminate()
    worker.join(15)
    assert worker.exitcode is not None and worker.exitcode != 0

    store = Store(path)
    try:
        row = store.db.execute(
            "SELECT lease_expires_at FROM scheduled_events WHERE id=?", (event["id"],)
        ).fetchone()
        assert store.recover_publishing_schedules(row["lease_expires_at"]) == 1
        # Protocol unit tests establish that Relay treats this explicit duplicate
        # response as confirmation. Completion inserts event and feed atomically.
        scheduler = Scheduler(store, _DuplicateAckRelay(), _Clock(row["lease_expires_at"]))
        assert asyncio.run(scheduler.run_once())
        assert store.scheduled_for_author(event["pubkey"])[0]["status"] == "published"
        assert (
            store.db.execute("SELECT count(*) FROM events WHERE id=?", (event["id"],)).fetchone()[0]
            == 1
        )
        rows = store.feed_since(0)
        assert len(rows) == 1
        assert rows[0][1]["id"] == event["id"]
    finally:
        store.close()


def test_cancel_while_publication_is_in_flight_cannot_cancel_accepted_event(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    path = str(tmp_path / "cancel-publish-race.db")
    event = sign_event("44" * 32, 1, "cancel while publishing", created_at=1000)
    _seed_schedule(path, event)
    queue = ctx.Queue()
    gate = ctx.Event()
    worker = _start_process(ctx, _scheduler_worker, path, 2000, queue, gate)
    assert queue.get(timeout=15) == ("upstream-accepted", event["id"])

    store = Store(path)
    try:
        assert store.cancel_schedule(event["id"], event["pubkey"], 2001) == "publishing"
        gate.set()
        assert queue.get(timeout=15) == ("finished", "published")
        _join_ok(worker)
        assert store.has_event(event["id"])
        assert len(store.feed_since(0)) == 1
    finally:
        gate.set()
        store.close()


def test_expired_claim_token_cannot_complete_or_retry_newer_claim(tmp_path):
    path = str(tmp_path / "stale-claim.db")
    event = sign_event("55" * 32, 1, "stale claim token", created_at=1000)
    _seed_schedule(path, event)
    store = Store(path)
    try:
        stale = store.claim_due_schedule(2000, lease_seconds=1)
        assert store.recover_publishing_schedules(2001) == 1
        current = store.claim_due_schedule(2001, lease_seconds=5)
        assert current["claim_token"] != stale["claim_token"]
        assert not store.finish_schedule(event["id"], "published", 2002, stale["claim_token"])
        assert not store.retry_schedule_claim(event["id"], stale["claim_token"], 2002)
        assert not store.renew_schedule_claim(event["id"], stale["claim_token"], 2002, 5)
        assert store.finish_schedule(event["id"], "published", 2002, current["claim_token"])
        assert len(store.feed_since(0)) == 1
    finally:
        store.close()
