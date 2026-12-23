"""Tests for NIP-72 moderated club communities (34550, 1111, 4550)."""

import json
import time

from chaupal.communities import APPROVAL_KIND, COMMUNITY_KIND, COMMUNITY_POST_KIND
from chaupal.config import Settings
from chaupal.events import public_key, sign_event
from chaupal.relay import Relay
from chaupal.store import Store

CLUB_A_SEC = "11" * 32
CLUB_B_SEC = "22" * 32
MOD_1_SEC = "33" * 32
MOD_2_SEC = "44" * 32
STUDENT_SEC = "55" * 32

CLUB_A_PUB = public_key(CLUB_A_SEC)
CLUB_B_PUB = public_key(CLUB_B_SEC)
MOD_1_PUB = public_key(MOD_1_SEC)
MOD_2_PUB = public_key(MOD_2_SEC)
STUDENT_PUB = public_key(STUDENT_SEC)


class _DummyClient:
    """Minimal stand-in for a live WebSocket client when calling Relay.accept_event."""

    def __init__(self):
        from collections import deque

        self.recent_posts = deque()


def _make_relay(tmp_path):
    store = Store(str(tmp_path / "test.db"))
    store.add_member(CLUB_A_PUB, "robotics", "club")
    store.add_member(CLUB_B_PUB, "music", "club")
    store.add_member(MOD_1_PUB, "mod1", "student")
    store.add_member(MOD_2_PUB, "mod2", "student")
    store.add_member(STUDENT_PUB, "student1", "student")
    relay = Relay(store, Settings())
    return relay, store


def _community_event(secret, d, name, mods, created_at=None):
    tags = [["d", d], ["name", name], ["description", f"{name} page"]]
    for mod in mods:
        tags.append(["p", mod, "", "moderator"])
    return sign_event(
        secret,
        COMMUNITY_KIND,
        "",
        tags=tags,
        created_at=created_at or int(time.time()),
    )


def _club_post(secret, club_pubkey, d, content="Hello club!", created_at=None):
    addr = f"{COMMUNITY_KIND}:{club_pubkey}:{d}"
    return sign_event(
        secret,
        COMMUNITY_POST_KIND,
        content,
        tags=[
            ["A", addr],
            ["a", addr],
            ["P", club_pubkey],
            ["p", club_pubkey],
            ["K", str(COMMUNITY_KIND)],
            ["k", str(COMMUNITY_KIND)],
        ],
        created_at=created_at or int(time.time()),
    )


def _approval(secret, club_pubkey, d, post, created_at=None):
    addr = f"{COMMUNITY_KIND}:{club_pubkey}:{d}"
    return sign_event(
        secret,
        APPROVAL_KIND,
        json.dumps(post),
        tags=[
            ["a", addr],
            ["e", post["id"]],
            ["p", post["pubkey"]],
            ["k", str(COMMUNITY_POST_KIND)],
        ],
        created_at=created_at or int(time.time()),
    )


def test_only_clubs_bhawans_departments_can_create_community(tmp_path):
    relay, store = _make_relay(tmp_path)
    client = _DummyClient()

    # Student is rejected
    student_comm = _community_event(STUDENT_SEC, "general", "Student Club", [MOD_1_PUB])
    ok, reason = relay.accept_event(student_comm, client=client)
    assert not ok
    assert reason.startswith("restricted:")

    # Club is accepted
    club_comm = _community_event(CLUB_A_SEC, "robotics", "Robotics Club", [MOD_1_PUB])
    ok, reason = relay.accept_event(club_comm, client=client)
    assert ok, reason

    # Bhawan and department are also accepted
    bhawan_sec = "66" * 32
    dept_sec = "77" * 32
    store.add_member(public_key(bhawan_sec), "rajendra", "bhawan")
    store.add_member(public_key(dept_sec), "ece", "department")
    assert relay.accept_event(
        _community_event(bhawan_sec, "rajendra", "Rajendra Bhawan", []), client=client
    )[0]
    assert relay.accept_event(_community_event(dept_sec, "ece", "ECE Dept", []), client=client)[0]


def test_moderator_approval_and_removal(tmp_path):
    relay, _ = _make_relay(tmp_path)
    client = _DummyClient()
    now = int(time.time())

    assert relay.accept_event(
        _community_event(CLUB_A_SEC, "robotics", "Robotics", [MOD_1_PUB], created_at=now),
        client=client,
    )[0]

    post1 = _club_post(STUDENT_SEC, CLUB_A_PUB, "robotics", "First post", created_at=now + 1)
    assert relay.accept_event(post1, client=client)[0]

    # Non-moderator approval is rejected
    bad_app = _approval(MOD_2_SEC, CLUB_A_PUB, "robotics", post1, created_at=now + 2)
    ok, reason = relay.accept_event(bad_app, client=client)
    assert not ok
    assert reason.startswith("restricted:")

    # Listed moderator approval is accepted
    good_app = _approval(MOD_1_SEC, CLUB_A_PUB, "robotics", post1, created_at=now + 3)
    ok, reason = relay.accept_event(good_app, client=client)
    assert ok, reason

    # Club updates 34550 removing MOD_1 and adding MOD_2
    assert relay.accept_event(
        _community_event(CLUB_A_SEC, "robotics", "Robotics", [MOD_2_PUB], created_at=now + 4),
        client=client,
    )[0]

    post2 = _club_post(STUDENT_SEC, CLUB_A_PUB, "robotics", "Second post", created_at=now + 5)
    assert relay.accept_event(post2, client=client)[0]

    # Removed moderator can no longer approve
    ok, reason = relay.accept_event(
        _approval(MOD_1_SEC, CLUB_A_PUB, "robotics", post2, created_at=now + 6), client=client
    )
    assert not ok
    assert reason.startswith("restricted:")

    # New moderator can approve
    ok, reason = relay.accept_event(
        _approval(MOD_2_SEC, CLUB_A_PUB, "robotics", post2, created_at=now + 7), client=client
    )
    assert ok, reason


def test_cross_club_approval_rejected(tmp_path):
    relay, _ = _make_relay(tmp_path)
    client = _DummyClient()
    now = int(time.time())

    assert relay.accept_event(
        _community_event(CLUB_A_SEC, "robotics", "Robotics", [MOD_1_PUB], created_at=now),
        client=client,
    )[0]
    assert relay.accept_event(
        _community_event(CLUB_B_SEC, "music", "Music", [MOD_2_PUB], created_at=now),
        client=client,
    )[0]

    # Post targets Club B
    post_b = _club_post(STUDENT_SEC, CLUB_B_PUB, "music", "Music jam", created_at=now + 1)
    assert relay.accept_event(post_b, client=client)[0]

    # Club A's moderator tries to approve Club B's post under Club A
    cross_app = _approval(MOD_1_SEC, CLUB_A_PUB, "robotics", post_b, created_at=now + 2)
    ok, reason = relay.accept_event(cross_app, client=client)
    assert not ok
    assert "does not belong" in reason


def test_hiding_club_post_also_hides_approval(tmp_path):
    relay, store = _make_relay(tmp_path)
    client = _DummyClient()
    now = int(time.time())

    assert relay.accept_event(
        _community_event(CLUB_A_SEC, "robotics", "Robotics", [MOD_1_PUB], created_at=now),
        client=client,
    )[0]
    post = _club_post(STUDENT_SEC, CLUB_A_PUB, "robotics", "Bad post", created_at=now + 1)
    assert relay.accept_event(post, client=client)[0]
    app = _approval(MOD_1_SEC, CLUB_A_PUB, "robotics", post, created_at=now + 2)
    assert relay.accept_event(app, client=client)[0]

    # Before hiding: both post and approval are returned
    assert len(store.query([{"kinds": [COMMUNITY_POST_KIND]}], 50)) == 1
    assert len(store.query([{"kinds": [APPROVAL_KIND]}], 50)) == 1
    assert not store.is_event_hidden(post)
    assert not store.is_event_hidden(app)

    # Admin hides the 1111 post
    assert store.set_hidden(post["id"], True, "spam")

    # Both post and approval are hidden from queries and broadcast check
    assert store.query([{"kinds": [COMMUNITY_POST_KIND]}], 50) == []
    assert store.query([{"kinds": [APPROVAL_KIND]}], 50) == []
    assert store.is_event_hidden(post)
    assert store.is_event_hidden(app)

    # Unhiding restores both
    assert store.set_hidden(post["id"], False)
    assert len(store.query([{"kinds": [COMMUNITY_POST_KIND]}], 50)) == 1
    assert len(store.query([{"kinds": [APPROVAL_KIND]}], 50)) == 1
    assert not store.is_event_hidden(app)


def test_backup_upload_accepts_out_of_order_approval(tmp_path):
    relay, _ = _make_relay(tmp_path)
    now = int(time.time())

    post = _club_post(STUDENT_SEC, CLUB_A_PUB, "robotics", "Synced post", created_at=now)
    app = _approval(MOD_1_SEC, CLUB_A_PUB, "robotics", post, created_at=now + 1)

    # Peer/backup upload (client=None) delivers 4550 BEFORE 34550 and 1111
    ok, reason = relay.accept_event(app, client=None)
    assert ok, reason

    # Malformed 4550 (missing a/e/p) is still rejected even on backup upload
    bad_app = sign_event(MOD_1_SEC, APPROVAL_KIND, "", tags=[["k", "1111"]], created_at=now + 2)
    ok, reason = relay.accept_event(bad_app, client=None)
    assert not ok
    assert reason.startswith("invalid:")
