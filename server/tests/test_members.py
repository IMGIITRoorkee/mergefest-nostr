import os
import sqlite3
import subprocess
import sys
from contextlib import closing

import pytest

from chaupal.events import public_key, sign_event
from chaupal.migrations import migrate
from chaupal.store import Store

# Public key test vector from NIP-19.
NPUB = "npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6"
NPUB_HEX = "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d"

# Encoded independently with @scure/base from the same public NIP-19 vector.
# The padding case sets the last unused bit and recomputes a valid Bech32 checksum.
BAD_PADDING = NPUB[:-7] + "3eyr0ng"
BECH32M = NPUB[:-6] + "3w8ktc"
NOTE_ID = "note" + NPUB[4:-6] + "4c58hj"


@pytest.fixture
def run_members(settings):
    def run(*args):
        return subprocess.run(
            [sys.executable, "-m", "chaupal.members", *args],
            env={**os.environ, "CHAUPAL_DB": settings.db_path},
            capture_output=True,
            text=True,
            check=False,
            timeout=10,
        )

    return run


def test_commands_update_a_running_relay(client, store, run_members, new_key):
    handle = "physics-dept"
    secret = new_key()
    pubkey = public_key(secret)
    assert run_members("reserve", handle).stdout.strip() == f"Reserved {handle}."
    added = run_members("add", handle, "--role", "department", "--pubkey", pubkey.upper())
    assert added.returncode == 0, added.stderr
    assert added.stdout.strip() == f"Added {handle} (department)."

    listed = run_members("list")
    assert listed.returncode == 0, listed.stderr
    assert f"{handle}\tdepartment\t{pubkey}" in listed.stdout
    assert f"Reserved handles:\n  {handle}" in listed.stdout
    assert client.get("/.well-known/nostr.json").json()["names"][handle] == pubkey

    with client.websocket_connect("/") as socket:
        event = sign_event(secret, 1, "Lab time changed")
        socket.send_json(["EVENT", event])
        assert socket.receive_json() == ["OK", event["id"], True, ""]

        removed = run_members("remove", handle)
        assert removed.returncode == 0, removed.stderr
        assert removed.stdout.strip() == f"Removed {handle}."
        assert handle not in client.get("/.well-known/nostr.json").json()["names"]
        assert store.reserved_handles() == [handle]

        event = sign_event(secret, 1, "Lab time changed again")
        socket.send_json(["EVENT", event])
        reply = socket.receive_json()
        assert reply[:3] == ["OK", event["id"], False]
        assert "only members" in reply[3]


@pytest.mark.parametrize("npub", [NPUB, NPUB.upper()])
def test_add_accepts_npub(store, run_members, npub):
    output = run_members("add", "quizclub", "--role", "club", "--pubkey", npub)
    assert output.returncode == 0, output.stderr
    assert store.member_by_handle("quizclub")["pubkey"] == NPUB_HEX


@pytest.mark.parametrize(
    ("handle", "role", "pubkey", "message"),
    [
        ("bad handle", "club", NPUB, "handle must be"),
        ("quizclub", "teacher", NPUB, "invalid choice"),
        ("quizclub", "club", NPUB[:-1] + "q", "checksum"),
        ("quizclub", "club", BAD_PADDING, "padding"),
        ("quizclub", "club", BECH32M, "checksum"),
        ("quizclub", "club", NOTE_ID, "public key must be"),
        ("quizclub", "club", NPUB_HEX[:-1] + "z", "public key must be"),
        ("quizclub", "club", NPUB[:4].upper() + NPUB[4:], "letter case"),
        ("quizclub", "club", NPUB[:-1], "32-byte"),
        ("quizclub", "club", NPUB[:-1] + "!", "Bech32 alphabet"),
        ("quizclub", "club", NPUB.upper().replace("K", "K"), "ASCII"),
        ("quizclub", "club", "1234", "public key must be"),
    ],
)
def test_add_fails_without_writing(store, run_members, handle, role, pubkey, message):
    result = run_members("add", handle, "--role", role, "--pubkey", pubkey)
    assert result.returncode == 1
    assert message in result.stderr
    assert "Traceback" not in result.stderr
    assert store.members() == []


def test_add_refuses_taken_handle_or_key(store, run_members, new_key):
    store.add_member(NPUB_HEX, "quizclub", "club")
    taken_handle = run_members(
        "add", "quizclub", "--role", "club", "--pubkey", public_key(new_key())
    )
    taken_key = run_members("add", "scienceclub", "--role", "club", "--pubkey", NPUB)
    for result, message in [(taken_handle, "handle is taken"), (taken_key, "key is already")]:
        assert result.returncode == 1
        assert message in result.stderr
        assert "Traceback" not in result.stderr


def test_existing_database_keeps_members(tmp_path, new_key):
    path = str(tmp_path / "legacy.db")
    pubkey = public_key(new_key())
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "CREATE TABLE members (pubkey TEXT PRIMARY KEY, handle TEXT NOT NULL UNIQUE, "
            "role TEXT NOT NULL, joined_at INTEGER NOT NULL)"
        )
        db.execute("INSERT INTO members VALUES (?, 'mathsdept', 'department', 1)", (pubkey,))

    migrate(path, workers_stopped=True)
    with closing(Store(path)) as store:
        assert store.member(pubkey) == {
            "pubkey": pubkey,
            "handle": "mathsdept",
            "role": "department",
            "joined_at": 1,
        }
        with pytest.raises(ValueError, match="protected handle"):
            store.add_member(public_key(new_key()), "rn4thsdept", check_protected=True)
        store.reserve_handle("physics-dept")
        assert store.reserved_handles() == ["physics-dept"]


def test_rename_updates_handle_reserves_old_and_keeps_posts(client, store, run_members, new_key):
    secret = new_key()
    pubkey = public_key(secret)
    store.add_member(pubkey, "oldclub", "club")

    with client.websocket_connect("/") as socket:
        event = sign_event(secret, 1, "First meeting at 6pm")
        socket.send_json(["EVENT", event])
        assert socket.receive_json() == ["OK", event["id"], True, ""]

    renamed = run_members("rename", "oldclub", "newclub")
    assert renamed.returncode == 0, renamed.stderr
    assert "Renamed oldclub to newclub" in renamed.stdout

    assert store.member(pubkey)["handle"] == "newclub"
    assert store.member_by_handle("oldclub") is None
    assert "oldclub" in store.reserved_handles()

    listed = run_members("list")
    assert f"newclub\tclub\t{pubkey}" in listed.stdout
    assert "Reserved handles:\n  oldclub" in listed.stdout

    names = client.get("/.well-known/nostr.json").json()["names"]
    assert names["newclub"] == pubkey
    assert "oldclub" not in names

    api_members = client.get("/api/members").json()["members"]
    assert any(m["handle"] == "newclub" and m["pubkey"] == pubkey for m in api_members)
    assert not any(m["handle"] == "oldclub" for m in api_members)

    # Old handle is reserved, so nobody else can join with it afterwards.
    with pytest.raises(ValueError, match="protected handle"):
        store.add_member(public_key(new_key()), "oldclub", check_protected=True)


def test_rename_refuses_invalid_cases(store, run_members, new_key):
    alice_key = public_key(new_key())
    bob_key = public_key(new_key())
    banned_key = public_key(new_key())
    store.add_member(alice_key, "alice", "student")
    store.add_member(bob_key, "mathsdept", "department")
    store.add_member(banned_key, "mallory", "student")
    store.ban_member("mallory")
    store.reserve_handle("admin")

    cases = [
        ("nobody", "newname", "no member has that handle"),
        ("alice", "alice", "must be different"),
        ("alice", "bad handle", "handle must be"),
        ("alice", "mathsdept", "handle is taken"),
        ("alice", "admin", "protected handle"),
        ("alice", "rn4thsdept", "protected handle"),
        ("mallory", "mallory2", "banned member"),
    ]
    for old_handle, new_handle, expected_error in cases:
        result = run_members("rename", old_handle, new_handle)
        assert result.returncode == 1
        assert expected_error in result.stderr
        assert "Traceback" not in result.stderr

    assert store.member(alice_key)["handle"] == "alice"
    assert store.member_by_handle("newname") is None
    assert "alice" not in store.reserved_handles()


def test_unreserve_releases_handle_for_signup_or_rename_back(store, run_members, new_key):
    secret = new_key()
    pubkey = public_key(secret)
    store.add_member(pubkey, "oldclub", "club")

    assert run_members("rename", "oldclub", "newclub").returncode == 0
    assert "oldclub" in store.reserved_handles()

    # Cannot rename back while oldclub is reserved.
    blocked = run_members("rename", "newclub", "oldclub")
    assert blocked.returncode == 1
    assert "protected handle" in blocked.stderr

    # Releasing oldclub lets the member rename back (or lets another user join).
    unreserved = run_members("unreserve", "oldclub")
    assert unreserved.returncode == 0, unreserved.stderr
    assert unreserved.stdout.strip() == "Unreserved oldclub."
    assert "oldclub" not in store.reserved_handles()

    renamed_back = run_members("rename", "newclub", "oldclub")
    assert renamed_back.returncode == 0, renamed_back.stderr
    assert store.member(pubkey)["handle"] == "oldclub"

    # Unreserving a handle that isn't reserved fails cleanly.
    missing = run_members("unreserve", "notreserved")
    assert missing.returncode == 1
    assert "not reserved" in missing.stderr
    assert "Traceback" not in missing.stderr


def test_club_can_fix_typo_in_own_handle(store, run_members, new_key):
    club_key = public_key(new_key())
    maths_key = public_key(new_key())
    store.add_member(club_key, "codlngclub", "club")
    store.add_member(maths_key, "maths_club", "club")

    r1 = run_members("rename", "codlngclub", "codingclub")
    assert r1.returncode == 0, r1.stderr
    assert store.member(club_key)["handle"] == "codingclub"

    r2 = run_members("rename", "maths_club", "maths-club")
    assert r2.returncode == 0, r2.stderr
    assert store.member(maths_key)["handle"] == "maths-club"


def test_api_members_lists_handle_key_and_role(client, store, new_key):
    expected = []
    for handle, role in [
        ("maths", "department"),
        ("meera", "student"),
        ("quizclub", "club"),
        ("ganga", "bhawan"),
    ]:
        pubkey = public_key(new_key())
        store.add_member(pubkey, handle, role)
        expected.append({"handle": handle, "pubkey": pubkey, "role": role})

    response = client.get("/api/members")

    assert response.status_code == 200
    assert response.json() == {"members": sorted(expected, key=lambda m: m["handle"])}
