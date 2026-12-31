"""Exercise deployed SQLite versions, not databases made with today's schema."""

import os
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Barrier

import pytest
from test_multiprocess import Relays

from chaupal import migrations
from chaupal.app import create_app
from chaupal.config import Settings
from chaupal.store import Store

FIXTURES = Path(__file__).parent / "fixtures" / "migrations"


def restore(path, number):
    with closing(sqlite3.connect(path)) as db:
        db.executescript((FIXTURES / f"v{number}.sql").read_text())
        assert migrations.version(db) == number


def definition(sql):
    # SQLite keeps inline documentation and formatting from each historical release.
    lines = (line for line in sql.splitlines() if not line.lstrip().startswith("--"))
    return "".join(" ".join(lines).split())


def schema(path):
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        return {
            name: definition(sql)
            for name, sql in db.execute("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL")
        }


@pytest.mark.parametrize("number", [0, 1, 3, 4])
def test_upgrade_matches_fresh_database(tmp_path, number):
    path, fresh = tmp_path / "old.db", tmp_path / "new.db"
    restore(path, number)
    migrations.migrate(str(fresh))
    assert migrations.migrate(str(path)) == number
    assert schema(path) == schema(fresh)
    with closing(Store(str(path))) as store:
        assert store.member_by_handle("example")["pubkey"] == "a" * 64
        assert store.query([{"#t": ["quiz"]}], 1)[0]["content"] == "hello"
        assert store.db.execute("SELECT expires_at FROM events").fetchone()[0] == 4102444800
        assert migrations.version(store.db) == migrations.VERSION
    before = path.read_bytes()
    assert migrations.migrate(str(path)) == migrations.VERSION
    assert path.read_bytes() == before


def command(path, module, *args):
    return subprocess.run(
        [sys.executable, "-m", f"chaupal.{module}", *args],
        env={**os.environ, "CHAUPAL_DB": str(path), "CHAUPAL_SYNC_SECRET": "unused"},
        text=True,
        capture_output=True,
        timeout=20,
    )


@pytest.mark.parametrize("newer", [False, True])
def test_version_gate_before_writes_or_sync(tmp_path, newer):
    path = tmp_path / "source.db"
    restore(path, 4)
    if newer:
        with closing(sqlite3.connect(path)) as db:
            db.execute("PRAGMA user_version = 999")
    number = 999 if newer else 4
    remedy = "Update Chaupal" if newer else "python -m chaupal.migrations"
    before = path.read_bytes()
    with pytest.raises(SystemExit, match=remedy):
        create_app(Settings(db_path=str(path)))
    commands = [("members", "list"), ("sync", "ws://127.0.0.1:1"), ("seed",)]
    if newer:
        commands.append(("migrations",))
    for args in commands:
        result = command(path, *args)
        assert result.returncode == 1
        assert remedy in result.stderr and f"version {number}" in result.stderr
        assert "Traceback" not in result.stderr
        assert path.read_bytes() == before

    copy = tmp_path / "copy.db"
    result = command(path, "backup", str(copy))
    assert result.returncode == 0, result.stderr
    assert f"version={number}" in result.stdout
    assert schema(copy) == schema(path)
    with closing(sqlite3.connect(copy)) as db:
        assert migrations.version(db) == number
    if not newer:
        assert command(copy, "migrations").returncode == 0
        with closing(Store(str(copy))) as store:
            assert store.member_by_handle("example")
    assert path.read_bytes() == before


def test_migration_rejects_empty_path():
    result = command("", "migrations")
    assert result.returncode == 1
    assert "CHAUPAL_DB" in result.stderr
    assert "Traceback" not in result.stderr
    assert not result.stdout


def test_migration_reports_restored_path_even_when_already_current(tmp_path):
    path = tmp_path / "restored copy.db"
    restore(path, 4)
    for message in ("Migrated database", "Nothing to do"):
        result = command(path, "migrations")
        assert result.returncode == 0, result.stderr
        assert str(path) in result.stdout and message in result.stdout
        with closing(sqlite3.connect(path)) as db:
            assert migrations.version(db) == migrations.VERSION


@pytest.mark.parametrize("number", [4, 999])
def test_seed_reset_replaces_incompatible_database(tmp_path, number):
    path = tmp_path / "sample.db"
    restore(path, 4)
    with closing(sqlite3.connect(path)) as db:
        db.execute(f"PRAGMA user_version = {number}")
    result = command(path, "seed", "--reset")
    assert result.returncode == 0, result.stderr
    with closing(Store(str(path))) as store:
        assert migrations.version(store.db) == migrations.VERSION
        assert not store.member_by_handle("example")
        assert store.member_by_handle("quizclub")


def test_missing_database_requires_setup(tmp_path):
    path = tmp_path / "missing.db"
    with pytest.raises(migrations.SchemaError, match="python -m chaupal.migrations"):
        Store(str(path))
    assert not path.exists()
    assert command(path, "seed").returncode == 0
    with closing(Store(str(path))) as store:
        assert store.members()


def test_failed_upgrade_rolls_back_schema_data_and_version(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    restore(path, 0)
    before = path.read_bytes()

    def fail(db):
        db.execute("DELETE FROM members")
        raise sqlite3.OperationalError("interrupted")

    with monkeypatch.context() as patch:
        patch.setattr(migrations, "MIGRATIONS", (*migrations.MIGRATIONS[:-1], fail))
        with pytest.raises(sqlite3.OperationalError, match="interrupted"):
            migrations.migrate(str(path))
    assert path.read_bytes() == before
    assert migrations.migrate(str(path)) == 0


@pytest.mark.multiprocess
def test_four_processes_on_old_database(tmp_path):
    relays = Relays(tmp_path)
    restore(relays.db, 1)
    try:
        workers = [relays.start() for _ in range(4)]
        for port, process in workers:
            assert process.wait(timeout=20) != 0
            log = (tmp_path / f"relay-{port}.log").read_text()
            assert "python -m chaupal.migrations" in log
        print("Before migration: all 4 workers refused version 1.")
        start = Barrier(4, timeout=10)

        def run(_):
            start.wait()
            return command(relays.db, "migrations")

        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(run, range(4)))
        for result in results:
            assert result.returncode == 0, result.stderr
            print(result.stdout.strip())
        assert sum("Migrated database" in r.stdout for r in results) == 1
        assert sum("Nothing to do" in r.stdout for r in results) == 3

        workers = [relays.start() for _ in range(4)]
        for port, process in workers:
            relays.wait_ready(port)
            assert process.poll() is None
        print(f"After migration: all 4 workers ready on version {migrations.VERSION}.")
    finally:
        relays.stop()


def test_already_deployed_tables_keep_their_rows(tmp_path):
    path = tmp_path / "upgrade.db"
    restore(path, 4)
    with closing(sqlite3.connect(path)) as db:
        db.executescript("""
            CREATE TABLE dismissed_reports (
                target_key TEXT PRIMARY KEY, reporters TEXT NOT NULL,
                event_id TEXT NOT NULL DEFAULT ''
            );
            INSERT INTO dismissed_reports VALUES ('target', '[]', 'event');
            CREATE TABLE deletions (
                event_id TEXT NOT NULL, pubkey TEXT NOT NULL, PRIMARY KEY (event_id, pubkey)
            );
            INSERT INTO deletions VALUES ('post', 'author');
            CREATE TABLE deleted_slots (
                pubkey TEXT NOT NULL, kind INTEGER NOT NULL,
                replacement_key TEXT NOT NULL, until INTEGER NOT NULL,
                PRIMARY KEY (pubkey, kind, replacement_key)
            );
            INSERT INTO deleted_slots VALUES ('author', 30023, 'notice', 123);
        """)
    migrations.migrate(str(path))
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT event_id FROM dismissed_reports").fetchall() == [("event",)]
        assert db.execute("SELECT * FROM deletions").fetchall() == [("post", "author")]
        assert db.execute("SELECT * FROM deleted_slots").fetchall() == [
            ("author", 30023, "notice", 123)
        ]
        assert db.execute("SELECT value FROM relay_state WHERE key='visibility'").fetchone() == (
            "fixture",
        )
