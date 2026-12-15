import os
import sqlite3
import subprocess
import sys
from contextlib import closing

import pytest

from chaupal.events import public_key, sign_event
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


def test_existing_database_keeps_members(settings, new_key):
    pubkey = public_key(new_key())
    with closing(sqlite3.connect(settings.db_path)) as db, db:
        db.execute(
            "CREATE TABLE members (pubkey TEXT PRIMARY KEY, handle TEXT NOT NULL UNIQUE, "
            "role TEXT NOT NULL, joined_at INTEGER NOT NULL)"
        )
        db.execute("INSERT INTO members VALUES (?, 'mathsdept', 'department', 1)", (pubkey,))

    with closing(Store(settings.db_path)) as store:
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
