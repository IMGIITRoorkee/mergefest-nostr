"""Checkpoint and transparency audit behavior across independent OS processes."""

import multiprocessing
import secrets

from chaupal.events import public_key, sign_event
from chaupal.store import Store


def _seed_log(path):
    store = Store(path)
    secret = secrets.token_hex(32)
    store.add_member(public_key(secret), "clubseed", role="club")
    event = sign_event(secret, 1, "seed transparency entry")
    assert store.add_event(event)
    store.close()
    return event


def _checkpoint_worker(path, seed, barrier, queue):
    store = Store(path)
    barrier.wait(timeout=20)
    head = store.save_tree_head(seed)
    queue.put(head)
    store.close()


def _insert_event_worker(path, event, barrier, queue):
    store = Store(path)
    barrier.wait(timeout=20)
    queue.put(store.add_event(event))
    store.close()


def _crash_inside_checkpoint_worker(path, seed, queue, gate):
    from chaupal import transparency

    original = transparency.sign_tree_head

    def hold_after_snapshot(size, root, timestamp, private_key):
        queue.put(("checkpoint-transaction-open", size))
        gate.wait(30)
        return original(size, root, timestamp, private_key)

    transparency.sign_tree_head = hold_after_snapshot
    store = Store(path)
    store.save_tree_head(seed)
    store.close()


def _save_checkpoint_worker(path, seed, previous_seed, queue):
    store = Store(path)
    head = store.save_tree_head(seed, previous_seed)
    queue.put(head)
    store.close()


def _process(ctx, target, *args):
    process = ctx.Process(target=target, args=args)
    process.start()
    return process


def _join_ok(process):
    process.join(20)
    assert not process.is_alive()
    assert process.exitcode == 0


def test_multiple_processes_create_one_checkpoint_for_identical_snapshot(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    path = str(tmp_path / "checkpoint-race.db")
    _seed_log(path)
    seed = secrets.token_hex(32)
    barrier = ctx.Barrier(3)
    queue = ctx.Queue()
    workers = [_process(ctx, _checkpoint_worker, path, seed, barrier, queue) for _ in range(2)]
    barrier.wait(timeout=20)
    heads = [queue.get(timeout=20), queue.get(timeout=20)]
    for worker in workers:
        _join_ok(worker)

    store = Store(path)
    try:
        assert heads[0] == heads[1]
        assert store.db.execute("SELECT count(*) FROM signed_tree_heads").fetchone()[0] == 1
        assert store.transparency_audit() == []
    finally:
        store.close()


def test_concurrent_process_event_insert_and_checkpoint_leave_valid_audit(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    path = str(tmp_path / "insert-checkpoint-race.db")
    first = _seed_log(path)
    secret = secrets.token_hex(32)
    event = sign_event(secret, 1, "concurrent transparency entry")
    setup = Store(path)
    setup.add_member(event["pubkey"], "clubwriter", role="club")
    setup.close()

    barrier = ctx.Barrier(3)
    queue = ctx.Queue()
    seed = secrets.token_hex(32)
    checkpoint_process = _process(ctx, _checkpoint_worker, path, seed, barrier, queue)
    insertion_process = _process(ctx, _insert_event_worker, path, event, barrier, queue)
    barrier.wait(timeout=20)
    results = [queue.get(timeout=20), queue.get(timeout=20)]
    _join_ok(checkpoint_process)
    _join_ok(insertion_process)

    store = Store(path)
    try:
        head = store.latest_tree_head()
        assert head["tree_size"] in (1, 2)
        assert store.transparency_tree().size == 2
        assert store.transparency_audit() == []
        assert store.transparency_proof(first["id"]) is not None
        assert store.transparency_proof(event["id"]) is not None
        assert True in results
    finally:
        store.close()


def test_process_restart_rolls_back_interrupted_checkpoint_transaction(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    path = str(tmp_path / "checkpoint-crash.db")
    _seed_log(path)
    queue = ctx.Queue()
    gate = ctx.Event()
    worker = _process(
        ctx, _crash_inside_checkpoint_worker, path, secrets.token_hex(32), queue, gate
    )
    message = queue.get(timeout=20)
    assert message[0] == "checkpoint-transaction-open"
    worker.terminate()
    worker.join(20)
    assert worker.exitcode is not None and worker.exitcode != 0

    restarted = Store(path)
    try:
        assert restarted.db.execute("SELECT count(*) FROM signed_tree_heads").fetchone()[0] == 0
        assert restarted.transparency_audit() == []
        head = restarted.save_tree_head(secrets.token_hex(32))
        assert head["tree_size"] == 1
        assert restarted.transparency_audit() == []
    finally:
        restarted.close()


def test_rotation_across_process_restarts_has_auditable_transition(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    path = str(tmp_path / "rotation-processes.db")
    _seed_log(path)
    old_seed = secrets.token_hex(32)
    new_seed = secrets.token_hex(32)

    first = ctx.Queue()
    worker = _process(ctx, _save_checkpoint_worker, path, old_seed, None, first)
    old_head = first.get(timeout=20)
    _join_ok(worker)

    second = ctx.Queue()
    worker = _process(ctx, _save_checkpoint_worker, path, new_seed, old_seed, second)
    new_head = second.get(timeout=20)
    _join_ok(worker)

    restarted = Store(path)
    try:
        assert old_head["key_id"] != new_head["key_id"]
        assert (
            restarted.db.execute("SELECT count(*) FROM signing_key_transitions").fetchone()[0] == 1
        )
        assert restarted.transparency_audit() == []
    finally:
        restarted.close()
