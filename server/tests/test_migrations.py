"""Upgrading old databases, and refusing the ones this code doesn't know.

old_databases/ has databases made by old commits of main; make.py there made them. Upgrades with
several real relay processes are in test_multiprocess.py.
"""

import json
import logging
import os
import re
import sqlite3
import subprocess
import sys
import threading
from contextlib import closing
from pathlib import Path

import pytest
from old_databases.make import OLD_DATABASES, load

from chaupal import migrations
from chaupal.backup import backup
from chaupal.events import public_key, sign_event
from chaupal.migrations import MIGRATIONS, DatabaseMismatch, Migration
from chaupal.registrations import registration
from chaupal.store import Store

SOURCE = Path(migrations.__file__).parent
CURRENT = len(MIGRATIONS)

every_old_database = pytest.mark.parametrize("old", OLD_DATABASES, ids=lambda path: path.stem)


def schema(db: sqlite3.Connection) -> dict:
    """Every table's columns and indexes, however they were made."""
    found = {}
    tables = db.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
    for (table,) in tables:
        indexes = {}
        for _, name, unique, origin, partial in db.execute(f"PRAGMA index_list({table})"):
            columns = [tuple(row)[1:] for row in db.execute(f"PRAGMA index_xinfo({name})")]
            indexes[name] = (unique, origin, partial, columns)
        found[table] = (
            [tuple(row)[1:] for row in db.execute(f"PRAGMA table_xinfo({table})")],
            indexes,
            [tuple(row) for row in db.execute(f"PRAGMA foreign_key_list({table})")],
        )
    return found


def contents(path: str) -> list[str]:
    """Everything in the database, without opening it with Store."""
    with closing(sqlite3.connect(path)) as db:
        version = db.execute("PRAGMA user_version").fetchone()[0]
        return [f"version {version}", *db.iterdump()]


def run(module: str, path: str, *args: str) -> subprocess.CompletedProcess:
    env = {**os.environ, "CHAUPAL_DB": path, "CHAUPAL_SYNC_SECRET": "01" * 32}
    return subprocess.run(
        [sys.executable, "-m", f"chaupal.{module}", *args],
        cwd=SOURCE.parent,
        env=env,
        capture_output=True,
        text=True,
    )


@pytest.fixture
def path(tmp_path):
    return str(tmp_path / "relay.db")


# ------------------------------------------------------------------- upgrading


@every_old_database
def test_an_old_database_becomes_the_same_as_a_new_one(old, path):
    load(old, path)
    with closing(Store(":memory:")) as new:
        expected = schema(new.db)
    for _ in range(2):  # and opening it again changes nothing
        with closing(Store(path, now=lambda: 1_766_000_100)) as store:
            assert schema(store.db) == expected
            assert migrations.version_of(store.db) == CURRENT
            assert not store.db.execute("PRAGMA foreign_key_check").fetchall()

            assert [m["handle"] for m in store.members()] == ["meera", "quizclub"]
            stored = {row[0][:2] for row in store.db.execute("SELECT id FROM events")}
            # Only the newest profile and notice are kept, and no ephemeral event.
            assert stored == {"02", "03", "04", "06", "08", "09"}
            assert [e["id"][:2] for e in store.query([{"#t": ["quiz"]}], 10)] == ["03"]
            assert [e["id"][:2] for e in store.query([{"#t": ["rules"]}], 10)] == ["06"]
            assert store.query([{"#e": ["03" * 32]}], 10) == []  # reports stay private
            expiries = store.db.execute(
                "SELECT id, expires_at FROM events WHERE expires_at IS NOT NULL"
            )
            assert [tuple(row) for row in expiries] == [("04" * 32, 4_000_000_000)]
            if old.stem[:2] != "v0":  # the first version had none of these
                assert store.is_hidden("09" * 32)
                assert store.is_banned("c3" * 32)
                assert store.reserved_handles() == ["director"]


@pytest.mark.parametrize(
    "old, number",
    [
        pytest.param(old, number, id=f"{old.stem}-{number}")
        for old in OLD_DATABASES
        for number in range(int(old.stem[1]) + 1, CURRENT + 1)
    ],
)
def test_a_crash_leaves_the_last_finished_version(old, number, path, monkeypatch):
    load(old, path)
    if number > int(old.stem[1]) + 1:
        monkeypatch.setattr(migrations, "MIGRATIONS", MIGRATIONS[: number - 1])
        Store(path).close()
    before = contents(path)

    def crash(db):
        MIGRATIONS[number - 1].run(db)
        raise KeyboardInterrupt

    broken = [*MIGRATIONS[: number - 1], Migration(MIGRATIONS[number - 1].name, crash)]
    monkeypatch.setattr(migrations, "MIGRATIONS", broken)
    with pytest.raises(KeyboardInterrupt):
        Store(path)
    assert contents(path) == before

    monkeypatch.setattr(migrations, "MIGRATIONS", MIGRATIONS)
    with closing(Store(path)) as store:
        assert migrations.version_of(store.db) == CURRENT


def test_a_crash_while_making_a_new_database_leaves_it_empty(path, monkeypatch):
    def crash(db):
        raise KeyboardInterrupt

    monkeypatch.setattr(migrations, "MIGRATIONS", [*MIGRATIONS, Migration("crash", crash)])
    with pytest.raises(KeyboardInterrupt):
        Store(path)
    assert len(contents(path)) == 3  # version 0, BEGIN and COMMIT
    assert contents(path)[0] == "version 0"


def test_posts_an_old_process_saved_wrongly_are_repaired(path, new_key):
    """A process from before migration 2 leaves out tags and expiry, even once they exist."""
    secret = new_key()
    tagged = sign_event(secret, 1, "tagged", [["t", "quiz"]], 100)
    expired = sign_event(secret, 1, "expired", [["expiration", "150"]], 100)
    before = sign_event(secret, 30023, "a", [["d", "x"], ["t", "old"], ["expiration", "150"]], 100)
    after = sign_event(secret, 30023, "b", [["d", "x"], ["t", "new"]], 101)
    with closing(Store(path, now=lambda: 100)) as store:
        for event in (tagged, expired, before):
            store.add_event(event)
    with closing(sqlite3.connect(path)) as db, db:  # no foreign keys, like that process
        db.execute("DROP TABLE migrations")
        db.execute("PRAGMA user_version = 4")
        db.execute("DELETE FROM event_tags WHERE event_id = ?", (tagged["id"],))
        db.execute("UPDATE events SET expires_at = NULL WHERE id = ?", (expired["id"],))
        raw = db.execute("SELECT raw FROM events WHERE id = ?", (before["id"],)).fetchone()[0]
        raw = raw.replace(before["id"], after["id"]).replace(
            '"old"], ["expiration", "150"]', '"new"]'
        )
        db.execute(
            "UPDATE events SET id = ?, created_at = 101, raw = ? WHERE id = ?",
            (after["id"], raw, before["id"]),
        )
    with closing(Store(path, now=lambda: 200)) as store:
        assert [e["id"] for e in store.query([{"#t": ["quiz"]}], 10)] == [tagged["id"]]
        assert store.query([{"#t": ["old"]}], 10) == []
        assert [e["id"] for e in store.query([{"#t": ["new"]}], 10)] == [after["id"]]
        assert {e["id"] for e in store.query([{}], 10)} == {tagged["id"], after["id"]}


# ------------------------------------------------------- the list, and its rules


def test_merged_migrations_keep_their_place():
    # Add new names at the end. If two pull requests both add a migration, the second to merge
    # gets a conflict here and in the list, and takes the next number.
    assert [migration.name for migration in MIGRATIONS] == [
        "replacement keys",
        "tag index",
        "expirations",
        "trending tags index",
        "one list of migrations",
        "repair tags and expirations",
    ]


def test_only_migrations_change_the_schema():
    change = re.compile(r"\b(CREATE|ALTER|DROP)\s+(UNIQUE\s+)?(TABLE|INDEX|TRIGGER|VIEW)\b", re.I)
    for file in SOURCE.glob("*.py"):
        if file.name != "migrations.py":
            assert not change.search(file.read_text()), f"{file.name}: use migrations.py"


def test_every_insert_names_its_columns():
    # Without the names, posting breaks as soon as a newer process adds a column.
    unnamed = re.compile(r"\bINTO\s+\w+\s*(?:\"\s*\"\s*)?(VALUES|SELECT)\b", re.I)
    for file in SOURCE.glob("*.py"):
        assert not unnamed.search(file.read_text()), f"{file.name}: name the columns"


def test_a_running_process_keeps_working_when_every_table_gets_a_column(client, store, new_key):
    club, student = new_key(), new_key()
    club_key, student_key = public_key(club), public_key(student)
    with closing(sqlite3.connect(store.path)) as newer, newer:
        for (table,) in newer.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        ).fetchall():
            newer.execute(f"ALTER TABLE {table} ADD COLUMN spare TEXT")

    store.add_member(club_key, "makers", "club")
    store.add_member(student_key, "tara")
    assert store.take_post_slot(student_key, 100, 1)
    post = sign_event(student, 1, "hello", [["t", "quiz"]])
    profile = sign_event(student, 0, "{}")
    tags = [["d", "lab"], ["title", "Lab"], ["start", "1"], ["capacity", "1"]]
    assert all(map(store.add_event, [post, profile, sign_event(club, 31923, "", tags)]))
    assert store.query([{"#t": ["quiz"]}], 10) == [post]
    assert store.feed_since(0)
    store.prune_feed(keep_seconds=-1)
    assert store.set_hidden(post["id"], True, "off topic")
    assert store.set_hidden(profile["id"], True)
    assert store.allow_import(1, 10)
    address = f"31923:{club_key}:lab"
    assert registration(store, student_key, address, "join", 0)["seated"]
    assert registration(store, student_key, address, "ticket")["ticket"]
    enroll = sign_event(student, 28701, json.dumps({"commitment": "1", "previous": None}))
    assert client.post("/api/feedback/register", json=enroll).json() is True
    assert client.get("/api/feedback/roster").json() == [enroll]
    store.save_pending_sign_in("state", "verifier", "binding")
    store.save_sign_in("hash", "account")
    store.rename_member("tara", "tara.s")
    store.ban_member("tara.s")
    snapshot = store.backup_snapshot(primary=True)
    with closing(Store(":memory:")) as other:
        other.apply_directory(snapshot)
        assert other.is_banned(student_key)


def test_a_migration_that_commits_halfway_is_refused(path, monkeypatch):
    def commits(db):
        db.executescript("CREATE TABLE half (x); CREATE TABLE other_half (x)")

    Store(path).close()
    monkeypatch.setattr(migrations, "MIGRATIONS", [*MIGRATIONS, Migration("commits", commits)])
    with pytest.raises(RuntimeError, match="executescript"):
        Store(path)


# ------------------------------------------------- several processes at one time


def test_opening_a_current_database_never_waits_for_a_writer(path):
    Store(path).close()
    with closing(sqlite3.connect(path, isolation_level=None)) as writer:
        writer.execute("BEGIN IMMEDIATE")
        Store(path).close()


def test_a_process_waits_while_another_upgrades(path, monkeypatch, caplog):
    load(OLD_DATABASES[-1], path)
    monkeypatch.setattr("chaupal.store.BUSY_SECONDS", 0.05)
    monkeypatch.setattr(migrations, "QUIET_WAIT_SECONDS", 0.05)
    other = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
    other.execute("PRAGMA journal_mode = WAL")
    other.execute("BEGIN IMMEDIATE")

    monkeypatch.setattr(migrations, "UPGRADE_WAIT_SECONDS", 0.1)
    with pytest.raises(sqlite3.OperationalError, match="start this one again"):
        Store(path)

    monkeypatch.setattr(migrations, "UPGRADE_WAIT_SECONDS", 60)
    release = threading.Timer(0.5, lambda: other.execute("COMMIT"))
    release.start()
    with caplog.at_level(logging.WARNING), closing(Store(path)) as store:
        assert migrations.version_of(store.db) == CURRENT
        # Ordinary writes go back to the short wait.
        assert store.db.execute("PRAGMA busy_timeout").fetchone()[0] == 50
    release.join()
    other.close()
    assert "Waiting for another process" in caplog.text


# ------------------------------------------- databases this code can't use


@pytest.fixture
def newer(path):
    Store(path).close()
    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA user_version = 99")
    return path


@pytest.mark.parametrize(
    "command",
    [
        ("members", "list"),
        ("members", "reserve", "director"),
        ("seed",),
        ("sync", "ws://127.0.0.1:1"),  # nothing listens there: it has to stop before connecting
        ("migrations",),
        ("migrations", "--check"),
    ],
    ids=" ".join,
)
def test_commands_refuse_a_newer_database(newer, command):
    before = contents(newer)
    result = run(command[0], newer, *command[1:])
    assert result.returncode == 1
    assert "version 99" in result.stderr and "Update the code" in result.stderr
    assert "Traceback" not in result.stderr
    assert contents(newer) == before


def test_the_relay_refuses_a_newer_database(newer):
    from chaupal.app import create_app
    from chaupal.config import Settings

    before = contents(newer)
    with pytest.raises(DatabaseMismatch, match="version 99.*Update the code"):
        create_app(Settings(db_path=newer))
    assert contents(newer) == before


def test_a_newer_database_can_still_be_backed_up(newer, tmp_path):
    target = tmp_path / "copy.db"
    result = run("backup", newer, str(target))
    assert result.returncode == 0
    assert "version=99" in result.stdout and "newer Chaupal" in result.stdout
    assert contents(str(target)) == contents(newer)


@every_old_database
def test_a_backup_keeps_the_version_it_was_made_at(old, path, tmp_path):
    load(old, path)
    target = tmp_path / "before-upgrade.db"
    events, members = backup(Path(path), target)
    assert (members, contents(str(target))) == (2, contents(path))
    # Restored later, onto this code, it upgrades like any other old database.
    with closing(Store(str(target))) as restored:
        assert migrations.version_of(restored.db) == CURRENT


@pytest.mark.parametrize(
    "change",
    ["UPDATE migrations SET name = 'saved searches' WHERE number = 6", "DROP TABLE migrations"],
)
def test_a_database_from_another_branch_is_refused(path, change):
    Store(path).close()
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(change)
    before = contents(path)
    with pytest.raises(DatabaseMismatch, match="branch that isn't merged"):
        Store(path)
    assert contents(path) == before


# --------------------------------------------- changes that need a full stop


@pytest.fixture
def needs_stop(path, monkeypatch):
    """A current database, and code with one more migration that old processes can't live with."""
    Store(path).close()
    drop = Migration("drop reasons", lambda db: db.execute("DROP TABLE hide_reasons"), True)
    monkeypatch.setattr(migrations, "MIGRATIONS", [*MIGRATIONS, drop])
    monkeypatch.setenv("CHAUPAL_DB", path)

    def command(*args) -> int:
        monkeypatch.setattr(sys, "argv", ["migrations", *args])
        return migrations.main()

    return command


def test_the_relay_never_runs_a_change_that_needs_a_stop(needs_stop, path, capsys):
    before = contents(path)
    with pytest.raises(DatabaseMismatch, match="Stop every relay process"):
        Store(path)
    assert needs_stop("--check") == 1
    assert "Stop every relay process" in capsys.readouterr().err
    assert contents(path) == before


def test_a_change_that_needs_a_stop_waits_for_idle_processes_too(needs_stop, path, capsys):
    idle = sqlite3.connect(path)
    idle.execute("SELECT count(*) FROM events").fetchone()
    before = contents(path)
    assert needs_stop() == 1
    assert "still has the database open" in capsys.readouterr().err
    assert contents(path) == before

    idle.close()
    assert needs_stop() == 0
    assert f"version {CURRENT + 1}, which is current" in capsys.readouterr().out
    with closing(Store(path)) as store:
        assert store.db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        assert "hide_reasons" not in schema(store.db)


def test_nothing_else_can_open_the_database_during_that_change(path, monkeypatch):
    Store(path).close()
    with closing(sqlite3.connect(path)) as db:
        migrations._take_whole_database(db)
        with closing(sqlite3.connect(path, timeout=0)) as other:
            with pytest.raises(sqlite3.OperationalError, match="locked"):
                other.execute("SELECT count(*) FROM events")


def test_a_new_database_needs_no_stop(needs_stop, tmp_path):
    with closing(Store(str(tmp_path / "new.db"))) as store:
        assert migrations.version_of(store.db) == CURRENT + 1


# ---------------------------------------------------------------- command line


def test_check_says_what_will_happen_and_changes_nothing(path):
    result = run("migrations", path, "--check")
    assert result.returncode == 0 and "no database" in result.stdout
    assert run("migrations", path).returncode == 1
    assert not Path(path).exists()

    load(OLD_DATABASES[-1], path)
    before = contents(path)
    result = run("migrations", path, "--check")
    assert result.returncode == 0
    assert f"at version 4. The relay will upgrade it to version {CURRENT}" in result.stdout
    assert contents(path) == before

    assert f"version {CURRENT}, which is current" in run("migrations", path).stdout
    assert run("migrations", path, "--check").returncode == 0
