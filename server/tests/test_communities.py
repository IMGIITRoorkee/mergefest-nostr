"""Tests for NIP-72 moderated club communities (34550, 1111, 4550)."""

import json
import time
from collections import deque

from chaupal.communities import APPROVAL_KIND, COMMUNITY_KIND, COMMUNITY_POST_KIND
from chaupal.config import Settings
from chaupal.events import public_key, sign_event
from chaupal.migrations import migrate
from chaupal.relay import Relay
from chaupal.store import Store


class _DummyClient:
    """Minimal stand-in for a live WebSocket client when calling Relay.accept_event."""

    def __init__(self):
        self.recent_posts = deque()


def _make_env(tmp_path, new_key):
    keys = {
        "club_a": new_key(),
        "club_b": new_key(),
        "mod_1": new_key(),
        "mod_2": new_key(),
        "student": new_key(),
    }
    pubs = {name: public_key(sec) for name, sec in keys.items()}
    path = str(tmp_path / "test.db")
    migrate(path)
    store = Store(path)
    store.add_member(pubs["club_a"], "robotics", "club")
    store.add_member(pubs["club_b"], "music", "club")
    store.add_member(pubs["mod_1"], "mod1", "student")
    store.add_member(pubs["mod_2"], "mod2", "student")
    store.add_member(pubs["student"], "student1", "student")
    relay = Relay(store, Settings())
    return relay, store, keys, pubs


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


def _approval(
    secret, club_pubkey, d, post, *, content=None, k_tag=str(COMMUNITY_POST_KIND), created_at=None
):
    addr = f"{COMMUNITY_KIND}:{club_pubkey}:{d}"
    tags = [
        ["a", addr],
        ["e", post["id"]],
        ["p", post["pubkey"]],
    ]
    if k_tag is not None:
        tags.append(["k", k_tag])
    return sign_event(
        secret,
        APPROVAL_KIND,
        json.dumps(post) if content is None else content,
        tags=tags,
        created_at=created_at or int(time.time()),
    )


def test_only_clubs_bhawans_departments_can_create_community(tmp_path, new_key):
    relay, store, keys, pubs = _make_env(tmp_path, new_key)
    client = _DummyClient()

    student_comm = _community_event(keys["student"], "general", "Student Club", [pubs["mod_1"]])
    ok, reason = relay.accept_event(student_comm, client=client)
    assert not ok
    assert reason.startswith("restricted:")

    club_comm = _community_event(keys["club_a"], "robotics", "Robotics Club", [pubs["mod_1"]])
    ok, reason = relay.accept_event(club_comm, client=client)
    assert ok, reason

    bhawan_sec = new_key()
    dept_sec = new_key()
    store.add_member(public_key(bhawan_sec), "rajendra", "bhawan")
    store.add_member(public_key(dept_sec), "ece", "department")
    assert relay.accept_event(
        _community_event(bhawan_sec, "rajendra", "Rajendra Bhawan", []), client=client
    )[0]
    assert relay.accept_event(_community_event(dept_sec, "ece", "ECE Dept", []), client=client)[0]


def test_moderator_approval_and_removal(tmp_path, new_key):
    relay, _, keys, pubs = _make_env(tmp_path, new_key)
    client = _DummyClient()
    now = int(time.time())

    assert relay.accept_event(
        _community_event(keys["club_a"], "robotics", "Robotics", [pubs["mod_1"]], created_at=now),
        client=client,
    )[0]

    post1 = _club_post(
        keys["student"], pubs["club_a"], "robotics", "First post", created_at=now + 1
    )
    assert relay.accept_event(post1, client=client)[0]

    bad_app = _approval(keys["mod_2"], pubs["club_a"], "robotics", post1, created_at=now + 2)
    ok, reason = relay.accept_event(bad_app, client=client)
    assert not ok
    assert reason.startswith("restricted:")

    good_app = _approval(keys["mod_1"], pubs["club_a"], "robotics", post1, created_at=now + 3)
    ok, reason = relay.accept_event(good_app, client=client)
    assert ok, reason

    assert relay.accept_event(
        _community_event(
            keys["club_a"], "robotics", "Robotics", [pubs["mod_2"]], created_at=now + 4
        ),
        client=client,
    )[0]

    post2 = _club_post(
        keys["student"], pubs["club_a"], "robotics", "Second post", created_at=now + 5
    )
    assert relay.accept_event(post2, client=client)[0]

    ok, reason = relay.accept_event(
        _approval(keys["mod_1"], pubs["club_a"], "robotics", post2, created_at=now + 6),
        client=client,
    )
    assert not ok
    assert reason.startswith("restricted:")

    ok, reason = relay.accept_event(
        _approval(keys["mod_2"], pubs["club_a"], "robotics", post2, created_at=now + 7),
        client=client,
    )
    assert ok, reason


def test_cross_club_approval_rejected(tmp_path, new_key):
    relay, _, keys, pubs = _make_env(tmp_path, new_key)
    client = _DummyClient()
    now = int(time.time())

    assert relay.accept_event(
        _community_event(keys["club_a"], "robotics", "Robotics", [pubs["mod_1"]], created_at=now),
        client=client,
    )[0]
    assert relay.accept_event(
        _community_event(keys["club_b"], "music", "Music", [pubs["mod_2"]], created_at=now),
        client=client,
    )[0]

    post_b = _club_post(keys["student"], pubs["club_b"], "music", "Music jam", created_at=now + 1)
    assert relay.accept_event(post_b, client=client)[0]

    cross_app = _approval(keys["mod_1"], pubs["club_a"], "robotics", post_b, created_at=now + 2)
    ok, reason = relay.accept_event(cross_app, client=client)
    assert not ok
    assert reason.startswith("invalid:")


def test_approval_requires_matching_content_and_k_1111(tmp_path, new_key):
    relay, _, keys, pubs = _make_env(tmp_path, new_key)
    client = _DummyClient()
    now = int(time.time())

    assert relay.accept_event(
        _community_event(keys["club_a"], "robotics", "Robotics", [pubs["mod_1"]], created_at=now),
        client=client,
    )[0]
    post = _club_post(
        keys["student"], pubs["club_a"], "robotics", "Original text", created_at=now + 1
    )
    assert relay.accept_event(post, client=client)[0]

    # Tampered text inside approval content is refused
    tampered = dict(post, content="Forged text!")
    ok, reason = relay.accept_event(
        _approval(
            keys["mod_1"],
            pubs["club_a"],
            "robotics",
            post,
            content=json.dumps(tampered),
            created_at=now + 2,
        ),
        client=client,
    )
    assert not ok
    assert reason.startswith("invalid:")

    # Non-JSON content is refused
    ok, reason = relay.accept_event(
        _approval(
            keys["mod_1"], pubs["club_a"], "robotics", post, content="not json", created_at=now + 3
        ),
        client=client,
    )
    assert not ok
    assert reason.startswith("invalid:")

    # Wrong k tag is refused
    ok, reason = relay.accept_event(
        _approval(keys["mod_1"], pubs["club_a"], "robotics", post, k_tag="1", created_at=now + 4),
        client=client,
    )
    assert not ok
    assert "k tag of 1111" in reason


def test_hiding_club_post_also_hides_approval(tmp_path, new_key):
    relay, store, keys, pubs = _make_env(tmp_path, new_key)
    client = _DummyClient()
    now = int(time.time())

    assert relay.accept_event(
        _community_event(keys["club_a"], "robotics", "Robotics", [pubs["mod_1"]], created_at=now),
        client=client,
    )[0]
    post = _club_post(keys["student"], pubs["club_a"], "robotics", "Bad post", created_at=now + 1)
    assert relay.accept_event(post, client=client)[0]
    app = _approval(keys["mod_1"], pubs["club_a"], "robotics", post, created_at=now + 2)
    assert relay.accept_event(app, client=client)[0]

    assert len(store.query([{"kinds": [COMMUNITY_POST_KIND]}], 50)) == 1
    assert len(store.query([{"kinds": [APPROVAL_KIND]}], 50)) == 1
    assert not store.is_event_hidden(post)
    assert not store.is_event_hidden(app)

    assert store.set_hidden(post["id"], True, "spam")

    assert store.query([{"kinds": [COMMUNITY_POST_KIND]}], 50) == []
    assert store.query([{"kinds": [APPROVAL_KIND]}], 50) == []
    assert store.is_event_hidden(post)
    assert store.is_event_hidden(app)

    assert store.set_hidden(post["id"], False)
    assert len(store.query([{"kinds": [COMMUNITY_POST_KIND]}], 50)) == 1
    assert len(store.query([{"kinds": [APPROVAL_KIND]}], 50)) == 1
    assert not store.is_event_hidden(app)


def test_backup_upload_accepts_out_of_order_approval(tmp_path, new_key):
    relay, _, keys, pubs = _make_env(tmp_path, new_key)
    now = int(time.time())

    post = _club_post(keys["student"], pubs["club_a"], "robotics", "Synced post", created_at=now)
    app = _approval(keys["mod_1"], pubs["club_a"], "robotics", post, created_at=now + 1)

    ok, reason = relay.accept_event(app, client=None)
    assert ok, reason

    bad_app = sign_event(keys["mod_1"], APPROVAL_KIND, "", tags=[["k", "1111"]], created_at=now + 2)
    ok, reason = relay.accept_event(bad_app, client=None)
    assert not ok
    assert reason.startswith("invalid:")
