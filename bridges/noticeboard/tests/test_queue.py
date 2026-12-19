import json
import logging
import secrets
import sqlite3
import traceback

import pytest
from chaupal.events import check_event, public_key

from bridge import Bridge, Queue, load_keys

NOW = 1781500000
TIME = "2026-06-14T10:00:00+05:30"
POSTED = "Posted on the noticeboard on 14 Jun 2026 at 10:00 IST"


def notice(id_="n1", **change):
    return {
        "id": id_,
        "department": "maths-dept",
        "title": "Tutorial moved",
        "text": "Tutorial 5 is in room 102.",
        "pdf": "https://notices.example/tutorial-5.pdf",
        "time": TIME,
        **change,
    }


@pytest.fixture
def bridge(keys, queue):
    return Bridge(keys, queue, clock=lambda: NOW)


def collect(bridge, *notices):
    bridge.collect({"notices": list(notices)})


def queued(bridge):
    return [post.event for post in bridge.queue.pending()]


def titles(bridge):
    return [event["content"].splitlines()[0] for event in queued(bridge)]


def test_new_notice_is_signed_by_its_department(bridge, keys):
    collect(bridge, notice())
    [event] = queued(bridge)
    assert check_event(event) is None
    assert event["pubkey"] == public_key(keys["maths-dept"])
    assert event["kind"] == 1
    assert event["content"] == (
        "Tutorial moved\n\nTutorial 5 is in room 102.\n\nhttps://notices.example/tutorial-5.pdf"
        f"\n\n{POSTED}"
    )
    assert not [tag for tag in event["tags"] if tag[0] == "e"]


def test_notice_without_a_pdf_is_posted(bridge):
    collect(bridge, notice(pdf=None))
    assert (
        queued(bridge)[0]["content"] == f"Tutorial moved\n\nTutorial 5 is in room 102.\n\n{POSTED}"
    )


def test_seeing_a_notice_again_queues_nothing(bridge):
    collect(bridge, notice())
    before = queued(bridge)
    # The same moment written another way, and the fields in another order.
    same = dict(reversed(notice(time="2026-06-14T04:30:00Z").items()))
    collect(bridge, same)
    assert queued(bridge) == before


def test_queued_posts_survive_a_restart_unchanged(bridge, keys, tmp_path):
    collect(bridge, notice())
    before = queued(bridge)
    bridge.queue.close()

    queue = Queue(tmp_path / "bridge.db")
    restarted = Bridge(keys, queue, clock=lambda: NOW + 500)
    collect(restarted, notice())
    assert queued(restarted) == before  # the same signature too, not only the same id
    queue.close()


def test_identical_notices_are_separate_posts(bridge):
    collect(bridge, notice("n1"), notice("n2"))
    assert len({event["id"] for event in queued(bridge)}) == 2


def test_notices_are_queued_by_time_then_id(bridge):
    late = "2026-06-14T11:00:00+05:30"
    collect(
        bridge,
        notice("a", title="Third", time=late),
        notice("c", title="Second"),
        notice("b", title="First"),
    )
    assert titles(bridge) == ["First", "Second", "Third"]


@pytest.mark.parametrize("time", [TIME, "2030-01-01T00:00:00+05:30"])
def test_post_is_dated_when_the_bridge_first_sees_the_notice(bridge, time):
    # Not when it went up: an app that caught up in between asks only for newer posts.
    collect(bridge, notice(time=time))
    assert queued(bridge)[0]["created_at"] == NOW


# ------------------------------------------------------------------ corrections


@pytest.mark.parametrize(
    "change",
    [
        {"title": "Tutorial cancelled"},
        {"text": "Tutorial 5 is in room 201."},
        {"pdf": None},
        {"time": "2026-06-14T12:00:00+05:30"},
    ],
)
def test_edit_queues_a_correction_pointing_at_the_first_post(bridge, change):
    collect(bridge, notice())
    collect(bridge, notice(**change))
    first, correction = queued(bridge)
    assert check_event(correction) is None
    assert correction["content"].startswith("Correction: ")
    assert ["e", first["id"], "", "mention"] in correction["tags"]
    assert correction["created_at"] == NOW


def test_correction_shows_the_notice_time(bridge):
    # Otherwise a correction to only the time would look the same as the first post.
    collect(bridge, notice())
    collect(bridge, notice(time="2026-06-14T12:00:00+05:30"))
    assert queued(bridge)[1]["content"].endswith(
        "Posted on the noticeboard on 14 Jun 2026 at 12:00 IST"
    )


def test_every_correction_points_at_the_first_post(bridge):
    for text in ("one", "two", "three", "one"):  # the last edit undoes the others
        collect(bridge, notice(text=text))
    first, *corrections = queued(bridge)
    assert len(corrections) == 3
    for correction in corrections:
        assert [tag[1] for tag in correction["tags"] if tag[0] == "e"] == [first["id"]]


def test_notice_that_disappears_and_returns_is_not_posted_again(bridge):
    collect(bridge, notice())
    collect(bridge)
    collect(bridge, notice())
    assert len(queued(bridge)) == 1


def test_new_department_signs_the_correction(bridge, keys):
    collect(bridge, notice())
    collect(bridge, notice(department="physics-dept"))
    first, correction = queued(bridge)
    assert correction["pubkey"] == public_key(keys["physics-dept"])
    assert ["e", first["id"], "", "mention"] in correction["tags"]


def test_old_department_never_signs_for_one_without_a_key(bridge, caplog):
    collect(bridge, notice())
    collect(bridge, notice(department="history-dept"))
    assert len(queued(bridge)) == 1
    assert "history-dept" in caplog.text


# --------------------------------------------------------------- skipped notices


def test_missing_key_is_logged_once_and_does_not_block_others(bridge, caplog):
    for _ in range(2):
        collect(bridge, notice("n1", department="history-dept"), notice("n2", title="Fine"))
    assert titles(bridge) == ["Fine"]
    [record] = caplog.records
    assert record.levelno == logging.WARNING
    assert "'n1'" in record.getMessage() and "history-dept" in record.getMessage()


def test_notice_is_posted_once_its_key_is_added(bridge, keys):
    collect(bridge, notice(department="history-dept"))
    keys["history-dept"] = secrets.token_hex(32)
    collect(bridge, notice(department="history-dept"))
    assert titles(bridge) == ["Tutorial moved"]  # a first post, not a correction


@pytest.mark.parametrize(
    "bad",
    [
        "not an object",
        {"id": "only-an-id"},
        notice(id_=""),
        notice(id_=7),
        notice(department="Maths Dept"),
        notice(title="  "),
        notice(text=None),
        notice(text="\ud800"),  # half a character, which can't be encoded
        notice(time="yesterday"),
        notice(time="2026-06-14T10:00:00"),  # no timezone
        notice(time="0001-01-01T00:00:00Z"),
        notice(time="9999-12-31T23:59:59Z"),
        notice(pdf="javascript:alert(1)"),
        notice(text="x" * 70_000),  # bigger than the relay takes
    ],
)
def test_bad_notice_is_logged_and_does_not_block_others(bridge, caplog, bad):
    collect(bridge, bad, notice("good", title="Fine"))
    assert titles(bridge) == ["Fine"]
    assert len(caplog.records) == 1


def test_id_used_twice_in_one_response_is_skipped(bridge, caplog):
    collect(bridge, notice("n1"), notice("n1", text="Other"), notice("n2", title="Fine"))
    assert titles(bridge) == ["Fine"]
    assert "'n1'" in caplog.text


@pytest.mark.parametrize("feed", [None, [], {}, {"notices": None}])
def test_feed_of_the_wrong_shape_is_an_error(bridge, feed):
    with pytest.raises(ValueError, match="feed"):
        bridge.collect(feed)


# ------------------------------------------------------------------------- keys


def write(tmp_path, text):
    path = tmp_path / "keys.json"
    path.write_text(text, encoding="utf-8")
    return path


def test_keys_are_loaded(tmp_path, keys):
    assert load_keys(write(tmp_path, json.dumps(keys))) == keys
    # Windows PowerShell puts a byte order mark at the start.
    assert load_keys(write(tmp_path, "\ufeff" + json.dumps(keys))) == keys


SECRET = secrets.token_hex(32)


@pytest.mark.parametrize(
    "text, message",
    [
        (f'{{"maths-dept": "{SECRET}"', "not valid JSON"),
        (json.dumps([SECRET]), "must be an object"),
        (json.dumps({"maths-dept": "1" * 64, "physics-dept": SECRET + "0"}), "entry 2"),
        (json.dumps({"maths-dept": SECRET + "\n"}), "entry 1"),
        (json.dumps({"maths-dept": [SECRET]}), "entry 1"),
        (json.dumps({"Maths Dept": SECRET}), "entry 1"),
        (json.dumps({SECRET: "maths-dept"}), "entry 1"),  # the wrong way round
        (json.dumps({"maths-dept": "0" * 64}), "entry 1"),  # not a usable key
        (json.dumps({"maths-dept": "f" * 64}), "entry 1"),
    ],
    ids=range(9),  # or pytest would print the keys as test names
)
def test_bad_keys_file_is_refused_without_showing_a_key(tmp_path, text, message):
    with pytest.raises(ValueError, match=message) as error:
        load_keys(write(tmp_path, text))
    assert SECRET not in "".join(traceback.format_exception(error.value))


def test_missing_keys_file_is_refused(tmp_path):
    with pytest.raises(ValueError, match="keys file"):
        load_keys(tmp_path / "nope.json")


def test_logs_and_queue_never_hold_a_secret_key(bridge, keys, caplog, tmp_path):
    caplog.set_level(logging.DEBUG)
    collect(bridge, notice("n1"), notice("n2", department="history-dept"), "bad")
    collect(bridge, notice("n1", text="Edited", department="physics-dept"))
    saved = (tmp_path / "bridge.db").read_bytes()
    assert caplog.records
    for secret in keys.values():
        assert secret not in caplog.text
        assert secret.encode() not in saved


# ------------------------------------------------------------------ the database


def test_corrupted_database_is_an_error_and_left_alone(tmp_path):
    path = tmp_path / "bridge.db"
    path.write_bytes(b"not a database, but long enough to look at" * 50)
    before = path.read_bytes()
    with pytest.raises(sqlite3.DatabaseError):
        Queue(path)
    assert path.read_bytes() == before


def test_two_bridges_on_one_database_queue_a_notice_once(bridge, keys, tmp_path):
    other = Bridge(keys, Queue(tmp_path / "bridge.db"), clock=lambda: NOW + 1)
    collect(bridge, notice())
    collect(other, notice())
    assert len(queued(bridge)) == 1
    other.queue.close()
