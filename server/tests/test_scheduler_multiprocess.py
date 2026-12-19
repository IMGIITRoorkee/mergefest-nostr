"""Releasing scheduled posts from real processes that share one database, including ones
killed just before and just after the commit."""

import json
import secrets
import subprocess
import sys
from pathlib import Path

import pytest

from chaupal.events import sign_event
from chaupal.store import Store

pytestmark = pytest.mark.multiprocess

SERVER = Path(__file__).resolve().parent.parent

# Runs in its own process: release what's due at `now`, in one of three ways.
WORKER = """
import json, os, sys
from chaupal.store import Store

mode, db, now = sys.argv[1], sys.argv[2], int(sys.argv[3])
store = Store(db)
if mode == "die-before-commit":
    add_event = store._add_event_in_transaction

    def add_then_die(event):
        add_event(event)  # The event and its feed row are written, but not committed.
        os._exit(17)

    store._add_event_in_transaction = add_then_die
    store.release_due(now)
elif mode == "die-after-commit":
    released = store.release_due(now)
    print(json.dumps([event["id"] for event in released]), flush=True)
    os._exit(17)
else:
    sys.stdin.readline()  # Wait until every racer is ready.
    print(json.dumps([event["id"] for event in store.release_due(now)]), flush=True)
"""


def worker(mode: str, db: str, now: int) -> subprocess.Popen:
    return subprocess.Popen(
        [sys.executable, "-c", WORKER, mode, db, str(now)],
        cwd=SERVER,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )


@pytest.fixture
def scheduled(tmp_path):
    """A database with one post scheduled for 2000, and the post."""
    db = str(tmp_path / "relay.db")
    store = Store(db)
    event = sign_event(secrets.token_hex(32), 1, "quiz at 8", created_at=2000)
    store.add_member(event["pubkey"], "quizclub", "club")
    store.schedule_event(event, 1000, 50)
    store.close()
    return db, event


def state(db: str, event: dict) -> tuple[bool, bool, int]:
    """Whether the post is still waiting, whether it was published, and its feed rows."""
    store = Store(db)
    try:
        waiting = bool(store.scheduled_for_author(event["pubkey"]))
        feed = [row for _, row, _ in store.feed_since(0) if row and row["id"] == event["id"]]
        return waiting, store.has_event(event["id"]), len(feed)
    finally:
        store.close()


def test_killed_before_the_commit_the_post_waits_for_the_next_try(scheduled):
    db, event = scheduled
    process = worker("die-before-commit", db, 2000)
    process.communicate(timeout=60)
    assert process.returncode == 17
    assert state(db, event) == (True, False, 0)

    process = worker("die-after-commit", db, 2000)
    out, _ = process.communicate(timeout=60)
    assert json.loads(out) == [event["id"]]
    assert state(db, event) == (False, True, 1)


def test_killed_after_the_commit_the_post_never_goes_out_again(scheduled):
    db, event = scheduled
    process = worker("die-after-commit", db, 2000)
    out, _ = process.communicate(timeout=60)
    assert process.returncode == 17
    assert json.loads(out) == [event["id"]]
    assert state(db, event) == (False, True, 1)

    racers = [worker("race", db, 9999) for _ in range(3)]
    results = [json.loads(racer.communicate("go\n", timeout=60)[0]) for racer in racers]
    assert results == [[], [], []]
    assert state(db, event) == (False, True, 1)


def test_processes_reaching_the_time_together_release_it_once(scheduled):
    db, event = scheduled
    racers = [worker("race", db, 2000) for _ in range(4)]
    for racer in racers:
        racer.stdin.write("go\n")
        racer.stdin.flush()
    results = [json.loads(racer.communicate(timeout=60)[0]) for racer in racers]
    assert sorted(results) == [[], [], [], [event["id"]]]
    assert state(db, event) == (False, True, 1)
