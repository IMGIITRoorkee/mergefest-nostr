import json
import logging
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from threading import Thread

import pytest
from chaupal.events import public_key
from websockets.sync.server import serve

import bridge as bridge_module
from bridge import Bridge, Job, Queue, run

HERE = Path(__file__).parent.parent


def notice(id_, hour=10, **change):
    return {
        "id": id_,
        "department": "maths-dept",
        "title": f"Notice {id_}",
        "text": "Made up.",
        "time": f"2026-06-14T{hour}:00:00+05:30",
        **change,
    }


@pytest.fixture(autouse=True)
def logs(caplog):
    caplog.set_level(logging.INFO, "bridge")
    return caplog


@pytest.fixture
def bridge(keys, queue, relay, noticeboard):
    return Bridge(keys, queue, noticeboard.url, relay.url)


def titles(events):
    return [event["content"].splitlines()[0] for event in events]


# ------------------------------------------------------------------ publishing


def test_queued_posts_reach_the_relay_once_and_in_order(bridge, relay, keys):
    relay.start()
    relay.add_member("maths-dept", keys["maths-dept"])
    bridge.collect({"notices": [notice("b", 11), notice("a", 10)]})
    bridge.publish()
    bridge.publish()
    assert titles(relay.posts()) == ["Notice a", "Notice b"]
    assert bridge.queue.pending() == []


def test_correction_reaches_the_relay_after_the_first_post_was_accepted(bridge, relay, keys):
    relay.start()
    relay.add_member("maths-dept", keys["maths-dept"])
    bridge.collect({"notices": [notice("a")]})
    bridge.publish()
    bridge.collect({"notices": [notice("a", text="Changed.")]})
    bridge.publish()
    first, correction = relay.posts()
    assert titles([correction]) == ["Correction: Notice a"]
    assert ["e", first["id"], "", "mention"] in correction["tags"]


def test_notice_from_the_noticeboard_reaches_the_relay(bridge, relay, noticeboard, keys):
    relay.start()
    noticeboard.start()
    for handle, key in keys.items():
        relay.add_member(handle, key)
    bridge.check_feed()
    bridge.publish()
    assert titles(relay.posts()) == [
        "Mid-sem seating plan",
        "Lab closed on Friday",
        "Extra office hours",
    ]


def test_notice_that_went_up_while_the_bridge_was_stopped_reaches_apps_that_caught_up(
    bridge, relay, noticeboard, keys
):
    # The noticeboard's notices went up days ago, and the bridge was stopped all along.
    relay.start()
    noticeboard.start()
    for handle, key in keys.items():
        relay.add_member(handle, key)
    # An app that catches up now asks only for posts dated after it last synced, less a minute.
    synced = int(time.time())
    bridge.check_feed()
    bridge.publish()
    assert len(relay.since(synced - 60)) == 3
    plan = next(post for post in relay.posts() if post["content"].startswith("Mid-sem"))
    assert plan["content"].endswith("Posted on the noticeboard on 14 Dec 2026 at 10:00 IST")


def test_refused_post_does_not_block_others_and_is_tried_again(bridge, relay, keys, logs):
    relay.start()
    relay.add_member("maths-dept", keys["maths-dept"])
    physics = notice("a", department="physics-dept")
    bridge.collect({"notices": [physics, notice("b", 11)]})
    bridge.collect({"notices": [{**physics, "text": "Changed."}]})
    bridge.publish()
    bridge.publish()
    assert titles(relay.posts()) == ["Notice b"]
    [warning] = [r.getMessage() for r in logs.records if r.levelno == logging.WARNING]
    assert "physics-dept" in warning and public_key(keys["physics-dept"]) in warning
    assert "only members can post" in warning

    relay.add_member("physics-dept", keys["physics-dept"])
    bridge.publish()
    assert titles(relay.posts()) == ["Notice b", "Notice a", "Correction: Notice a"]


# --------------------------------------------------------------------- crashes

# Runs the real program, but the process dies on the spot at the chosen moment.
CRASH = """
import os, sys, bridge
def die(*args):
    os._exit(9)
if sys.argv.pop(1) == "before sending":
    bridge.send = die
else:
    bridge.Queue.mark_accepted = die
bridge.main()
"""


@pytest.mark.parametrize("moment, sent", [("before sending", 0), ("after acceptance", 1)])
def test_crash_never_loses_or_repeats_a_post(
    moment, sent, relay, noticeboard, keys, tmp_path, logs
):
    relay.start()
    noticeboard.start()
    for handle, key in keys.items():
        relay.add_member(handle, key)
    keys_file = tmp_path / "keys.json"
    keys_file.write_text(json.dumps(keys))
    db = tmp_path / "crash.db"

    options = ["--feed", noticeboard.url, "--relay", relay.url]
    options += ["--keys", str(keys_file), "--db", str(db)]
    crashed = subprocess.run(
        [sys.executable, "-c", CRASH, moment, *options],
        cwd=HERE,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert crashed.returncode == 9, crashed.stderr
    assert not any(key in crashed.stdout + crashed.stderr for key in keys.values())
    assert len(relay.posts()) == sent

    queue = Queue(db)
    saved = [post.event for post in queue.pending()]
    assert len(saved) == 3
    restarted = Bridge(keys, queue, noticeboard.url, relay.url)
    restarted.check_feed()
    restarted.publish()
    queue.close()
    assert relay.posts() == saved  # the very same events, signatures included
    assert logs.text.count("duplicate") == sent


# --------------------------------------------------------------- strange relays


@contextmanager
def scripted_relay(*replies):
    """Answers the first post with these replies, then hangs up."""

    def handle(ws):
        id_ = json.loads(ws.recv())[1]["id"]
        for reply in replies:
            ws.send(reply.replace("ID", id_))

    with serve(handle, "127.0.0.1", 0) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        yield f"ws://127.0.0.1:{server.socket.getsockname()[1]}"
        server.shutdown()


@pytest.mark.parametrize(
    "replies",
    [
        [],  # the answer is lost
        ["not json"],
        ['["OK", "someone-else", true, ""]'],
        ['["OK", "ID"]'],
        ['["OK", "ID", "true", ""]'],
        ['{"OK": "ID"}'],
    ],
)
def test_post_waits_unless_the_relay_clearly_accepts_it(bridge, replies):
    bridge.collect({"notices": [notice("a")]})
    before = bridge.queue.pending()
    with scripted_relay(*replies) as bridge.relay_url:
        with pytest.raises(bridge_module.OUTAGES):
            bridge.publish()
    assert bridge.queue.pending() == before


def test_relay_that_never_answers_counts_as_down(bridge, monkeypatch):
    monkeypatch.setattr(bridge_module, "TIMEOUT", 0.2)
    bridge.collect({"notices": [notice("a")]})

    def handle(ws):
        for _ in ws:
            pass

    with serve(handle, "127.0.0.1", 0) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        bridge.relay_url = f"ws://127.0.0.1:{server.socket.getsockname()[1]}"
        with pytest.raises(bridge_module.OUTAGES):
            bridge.publish()
        server.shutdown()
    assert len(bridge.queue.pending()) == 1


def test_other_messages_before_the_answer_are_ignored(bridge):
    bridge.collect({"notices": [notice("a")]})
    replies = ['["EOSE", "x"]', '["OK", "someone-else", false, ""]', '["OK", "ID", true, ""]']
    with scripted_relay(*replies) as bridge.relay_url:
        bridge.publish()
    assert bridge.queue.pending() == []


def test_notice_message_counts_as_a_refusal(bridge, logs):
    # The relay answers a message it can't read with NOTICE, and never sends an OK for it.
    bridge.collect({"notices": [notice("a")]})
    with scripted_relay('["NOTICE", "error: message is too big"]') as bridge.relay_url:
        bridge.publish()
    assert len(bridge.queue.pending()) == 1
    assert "message is too big" in logs.text


# --------------------------------------------------------------------- outages


class Stop(Exception):
    pass


class FakeTime:
    """Time that only moves when the bridge sleeps, so hours pass in an instant."""

    def __init__(self, until):
        self.now = 0
        self.until = until

    def clock(self):
        return self.now

    def sleep(self, seconds):
        assert seconds > 0
        self.now += seconds
        if self.now > self.until:
            raise Stop


def simulate(until, **actions):
    """Run each action for a while and return the times it ran at."""
    fake = FakeTime(until)
    times = {name: [] for name in actions}

    def job(name, action):
        def recorded():
            times[name].append(fake.now)
            action(fake.now)

        return Job(name, recorded)

    with pytest.raises(Stop):
        run([job(*item) for item in actions.items()], fake.clock, fake.sleep)
    return times


def down_until(end):
    def action(now):
        if now < end:
            raise ConnectionRefusedError("refused")

    return action


def test_healthy_jobs_run_every_minute():
    assert simulate(180, feed=down_until(0))["feed"] == [0, 60, 120, 180]


def test_waits_grow_to_a_limit_and_reset():
    times = simulate(4000, relay=down_until(2800))["relay"]
    waits = [b - a for a, b in zip(times, times[1:], strict=False)]
    assert waits[:7] == [60, 120, 240, 480, 900, 900, 900]
    assert set(waits[7:]) == {60}


def test_relay_outage_does_not_slow_down_the_feed():
    times = simulate(600, feed=down_until(0), relay=down_until(9999))
    assert times["feed"] == list(range(0, 601, 60))
    assert times["relay"] == [0, 60, 180, 420]


def test_bug_in_the_bridge_is_not_mistaken_for_an_outage():
    def bug(now):
        raise ZeroDivisionError

    with pytest.raises(ZeroDivisionError):
        simulate(60, relay=bug)


def test_outage_and_recovery_are_logged(logs):
    simulate(200, relay=down_until(100))
    assert "relay is down (refused), trying again in 60 s" in logs.text
    assert "relay is down (refused), trying again in 120 s" in logs.text
    assert logs.text.count("relay is back") == 1


def test_relay_restart_is_caught_up_in_order(bridge, relay, keys):
    relay.start()
    relay.add_member("maths-dept", keys["maths-dept"])
    first = notice("a", 10)
    bridge.collect({"notices": [first]})
    bridge.publish()

    relay.stop()
    bridge.collect({"notices": [first, notice("b", 11)]})
    with pytest.raises(bridge_module.OUTAGES):
        bridge.publish()
    bridge.collect({"notices": [first, notice("b", 11, text="Changed."), notice("c", 12)]})

    relay.start()
    bridge.publish()
    assert titles(relay.posts()) == [
        "Notice a",
        "Notice b",
        "Correction: Notice b",
        "Notice c",
    ]
    assert bridge.queue.pending() == []


def test_feed_outage_is_caught_up(bridge, noticeboard):
    with pytest.raises(bridge_module.OUTAGES):
        bridge.check_feed()
    noticeboard.start()
    bridge.check_feed()
    assert len(bridge.queue.pending()) == 3


@pytest.mark.parametrize("body", ["{not json", "[]", '"\xff"'])
def test_unreadable_feed_counts_as_down(bridge, tmp_path, body):
    page = tmp_path / "feed.json"
    page.write_bytes(body.encode("latin-1"))
    bridge.feed_url = page.as_uri()
    with pytest.raises(bridge_module.OUTAGES):
        bridge.check_feed()


# ----------------------------------------------------------------- the program


@pytest.mark.parametrize("problem", ["keys", "database"])
def test_bad_setup_stops_with_a_clear_message(problem, keys, tmp_path, monkeypatch, capsys):
    secret = keys["maths-dept"]
    keys_file = tmp_path / "keys.json"
    keys_file.write_text(secret if problem == "keys" else json.dumps(keys))
    db = tmp_path / "broken.db"
    db.write_bytes(b"this is not a database " * 100)
    monkeypatch.setattr(sys, "argv", ["bridge.py", "--keys", str(keys_file), "--db", str(db)])
    with pytest.raises(SystemExit) as stopped:
        bridge_module.main()
    assert problem in str(stopped.value.code)
    assert secret not in str(stopped.value.code) + capsys.readouterr().err
