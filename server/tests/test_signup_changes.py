"""Telling people when an event they signed up for moves or is removed."""

import json
import sqlite3
import time
import urllib.request
from contextlib import closing

import pytest
from test_multiprocess import Relays, publish
from test_registrations import PATH, signed

from chaupal import migrations
from chaupal.events import public_key, sign_event
from chaupal.registrations import changes, got_it, registration
from chaupal.store import Store

FRIDAY, SATURDAY, SUNDAY = "2000000000", "2000086400", "2000172800"
FIRST = {"start": FRIDAY, "end": "", "place": "LHC 101"}
SECOND = {"start": SATURDAY, "end": "", "place": "LHC 204"}
THIRD = {"start": SUNDAY, "end": "", "place": "LHC 301"}


def workshop_event(club, details, age=100, content="Bring a laptop", **tags):
    tags = {
        "d": "lab",
        "title": "Robotics workshop",
        "start": details["start"],
        "location": details["place"],
        "capacity": "1",
        **({"end": details["end"]} if details["end"] else {}),
        **tags,
    }
    return sign_event(club, 31923, content, [list(t) for t in tags.items()], int(time.time()) - age)


class Workshop:
    def __init__(self, store, new_key):
        self.store = store
        self.club, self.secret, self.second_secret = new_key(), new_key(), new_key()
        self.member, self.second = public_key(self.secret), public_key(self.second_secret)
        self.address = f"31923:{public_key(self.club)}:lab"
        store.add_member(public_key(self.club), "robotics", "club")
        store.add_member(self.member, "tara")
        store.add_member(self.second, "mira")
        self.age = 100
        self.edit(FIRST)

    def edit(self, details, **options):
        self.age -= 1
        self.event = workshop_event(self.club, details, self.age, **options)
        assert self.store.add_event(self.event)

    def join(self, seen=None, revision=0):
        return registration(self.store, self.member, self.address, "join", revision, seen)

    def delete(self):
        self.age -= 1
        tags = [["e", self.event["id"]], ["a", self.address]]
        request = sign_event(self.club, 5, "", tags, int(time.time()) - self.age)
        self.store.add_event(request)

    def told(self, member=None):
        """What the member is told: the old and new details, or "removed"."""
        return [
            "removed" if c.get("removed") else (c["changed"]["old"], c["changed"]["new"])
            for c in changes(self.store, member or self.member)
        ]


@pytest.fixture
def workshop(store, new_key):
    return Workshop(store, new_key)


def test_edits_before_they_look_are_one_message(workshop):
    workshop.join(FIRST)
    assert workshop.told() == []
    workshop.edit(SECOND)
    assert workshop.told() == [(FIRST, SECOND)]
    # Looking isn't "Got it", so the third version is still compared with the first.
    workshop.edit(THIRD)
    assert workshop.told() == [(FIRST, THIRD)]
    status = registration(workshop.store, workshop.member, workshop.address)
    assert status["changed"] == {"title": "Robotics workshop", "old": FIRST, "new": THIRD}

    got_it(workshop.store, workshop.member, workshop.address, THIRD)
    assert workshop.told() == []
    assert "changed" not in registration(workshop.store, workshop.member, workshop.address)


def test_an_undone_change_and_a_typo_fix_say_nothing(workshop):
    workshop.join(FIRST)
    workshop.edit(SECOND)
    workshop.edit(FIRST)
    assert workshop.told() == []
    workshop.edit({**FIRST, "place": "  LHC   101 "}, content="Bring your laptop", title="Robots")
    assert workshop.told() == []


def test_a_change_while_the_message_is_open_still_shows(workshop):
    workshop.join(FIRST)
    workshop.edit(SECOND)
    shown = workshop.told()[0][1]
    workshop.edit(THIRD)
    got_it(workshop.store, workshop.member, workshop.address, shown)
    assert workshop.told() == [(SECOND, THIRD)]


def test_joining_saves_what_the_card_showed(workshop):
    workshop.edit(SECOND)
    status = workshop.join(FIRST)
    assert status["seated"] and status["changed"]["new"] == SECOND
    # Repeating the join after a lost reply doesn't hide the change.
    workshop.join(SECOND)
    assert workshop.told() == [(FIRST, SECOND)]


def test_leaving_and_joining_again_starts_from_the_new_details(workshop):
    workshop.join(FIRST)
    workshop.edit(SECOND)
    left = registration(workshop.store, workshop.member, workshop.address, "leave", 1)
    assert "changed" not in left
    assert workshop.told() == []
    workshop.join(SECOND, revision=2)
    assert workshop.told() == []


def test_waitlist_is_told_and_the_club_gets_counts_only(workshop):
    workshop.join(FIRST)
    registration(workshop.store, workshop.second, workshop.address, "join", 0, FIRST)
    workshop.edit(SECOND)
    (waiting,) = changes(workshop.store, workshop.second)
    assert waiting["position"] == 1 and waiting["changed"]["new"] == SECOND
    club = public_key(workshop.club)
    assert changes(workshop.store, club) == []
    counts = registration(workshop.store, club, workshop.address)
    assert counts.keys() == {"revision", "seated", "position", "available", "taken", "waiting"}


@pytest.mark.parametrize("how", ["deleted", "hidden"])
def test_a_removed_event_is_told_once(workshop, how):
    workshop.join(FIRST)
    registration(workshop.store, workshop.second, workshop.address, "join", 0, FIRST)
    registration(workshop.store, workshop.second, workshop.address, "leave", 1)
    if how == "deleted":
        workshop.delete()
    else:
        workshop.store.set_hidden_address(workshop.address, True)
    (removed,) = changes(workshop.store, workshop.member)
    # Nothing from a hidden event itself, only what this person already knew.
    assert removed == {"workshop": workshop.address, "removed": True, "old": FIRST}
    assert workshop.told(workshop.second) == []

    got_it(workshop.store, workshop.member, workshop.address, None)
    assert workshop.told() == []
    if how == "deleted":
        workshop.edit(FIRST)
    else:
        workshop.store.set_hidden_address(workshop.address, False)
    assert workshop.told() == [({**FIRST, "removed": True}, FIRST)]


@pytest.mark.parametrize(("end_in", "told"), [(None, False), (-5, False), (600, True)])
def test_events_that_are_over_are_left_out(workshop, end_in, told):
    now = int(time.time())
    workshop.join(FIRST)
    # Without an end, an event lasts an hour, like on the card.
    over = {"start": str(now - 7200), "end": str(now + end_in) if end_in else "", "place": "LHC"}
    workshop.edit(over)
    assert bool(workshop.told()) is told
    got_it(workshop.store, workshop.member, workshop.address, over)
    workshop.delete()
    assert bool(workshop.told()) is told


def test_requests_over_http(client, workshop):
    def post(action, secret=workshop.secret, **extra):
        return client.post(PATH, **signed(secret, workshop.address, action, **extra))

    assert post("join", seen=FIRST).json()["seated"]
    workshop.edit(SECOND)
    reply = post("changes")
    assert reply.headers["cache-control"] == "no-store"
    assert [c["workshop"] for c in reply.json()["changes"]] == [workshop.address]
    assert post("changes", workshop.second_secret).json() == {"changes": []}
    assert post("changes", "1" * 64).status_code == 403
    # Someone who didn't sign up can't store anything.
    assert post("seen", workshop.second_secret, seen=FIRST).status_code == 200
    rows = workshop.store.db.execute("SELECT member FROM workshop_registrations").fetchall()
    assert [tuple(row) for row in rows] == [(workshop.member,)]
    assert post("seen", seen=SECOND).status_code == 200
    assert post("changes").json() == {"changes": []}


@pytest.mark.parametrize(
    "seen",
    [
        "LHC 101",
        [],
        {},
        {"start": FRIDAY, "place": "LHC 101"},
        {**FIRST, "note": "anything"},
        {**FIRST, "removed": True},
        {**FIRST, "start": 2000000000},
        {**FIRST, "place": {"name": "LHC"}},
        {**FIRST, "place": "\ud800"},
    ],
)
def test_only_short_event_details_are_stored(client, workshop, seen):
    for action in ("join", "seen"):
        reply = client.post(PATH, **signed(workshop.secret, workshop.address, action, seen=seen))
        assert reply.status_code == 400
    assert not workshop.store.db.execute("SELECT 1 FROM workshop_registrations").fetchone()


def test_a_long_place_is_cut_and_still_matches(workshop, client):
    long = {**FIRST, "place": "LHC " * 5000}
    workshop.edit(long)
    client.post(PATH, **signed(workshop.secret, workshop.address, "join", seen=long))
    (saved,) = workshop.store.db.execute("SELECT seen FROM workshop_registrations").fetchone()
    assert len(json.loads(saved)["place"]) == 200
    assert workshop.told() == []


def test_sign_ups_from_before_the_upgrade(tmp_path, monkeypatch, new_key):
    path = str(tmp_path / "old.db")
    with monkeypatch.context() as patch:
        patch.setattr(migrations, "MIGRATIONS", migrations.MIGRATIONS[:5])
        patch.setattr(migrations, "VERSION", 5)
        migrations.migrate(path)
    club, member = new_key(), public_key(new_key())
    author = public_key(club)
    with closing(sqlite3.connect(path)) as db, db:
        for key, name, role in [(author, "robotics", "club"), (member, "tara", "student")]:
            db.execute("INSERT INTO members VALUES (?, ?, ?, 0)", (key, name, role))
        for key in ("lab", "hidden", "gone"):
            if key != "gone":
                event = workshop_event(club, FIRST, d=key)
                db.execute(
                    "INSERT INTO events (id, pubkey, created_at, kind, raw, replacement_key)"
                    " VALUES (?, ?, ?, 31923, ?, ?)",
                    (event["id"], author, event["created_at"], json.dumps(event), key),
                )
            db.execute(
                "INSERT INTO workshop_registrations (workshop, member, revision, active)"
                " VALUES (?, ?, 1, 1)",
                (f"31923:{author}:{key}", member),
            )
        db.execute("INSERT INTO hidden_slots VALUES (?, 31923, 'hidden')", (author,))

    assert migrations.migrate(path) == 5
    with closing(Store(path)) as store:
        assert changes(store, member) == []
        assert registration(store, member, f"31923:{author}:lab")["seated"]
        store.add_event(workshop_event(club, SECOND, 50))
        (told,) = changes(store, member)
        assert told["changed"]["old"] == FIRST and told["changed"]["new"] == SECOND


@pytest.mark.multiprocess
def test_an_edit_through_one_process_is_read_through_another(tmp_path, new_key):
    relays = Relays(tmp_path)
    migrations.migrate(relays.db)
    try:
        with closing(Store(relays.db)) as store:
            workshop = Workshop(store, new_key)
            workshop.join(FIRST)
        ports = [relays.start()[0] for _ in range(2)]
        for port in ports:
            relays.wait_ready(port)
        assert publish(relays.connect(ports[0]), workshop_event(workshop.club, SECOND, 10))
        origin = f"http://127.0.0.1:{ports[1]}"
        request = signed(workshop.secret, workshop.address, "changes", origin=origin)
        with urllib.request.urlopen(
            urllib.request.Request(origin + PATH, request["content"], request["headers"])
        ) as reply:
            (told,) = json.load(reply)["changes"]
        assert told["changed"]["old"] == FIRST and told["changed"]["new"] == SECOND
    finally:
        relays.stop()
