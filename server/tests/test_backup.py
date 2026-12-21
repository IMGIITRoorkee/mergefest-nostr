import errno
import os
import shutil
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path

import pytest

from chaupal.backup import backup
from chaupal.events import public_key, sign_event
from chaupal.store import Store


def test_cli_copies_uncheckpointed_data_and_moderation(store, member_key, new_key, tmp_path):
    store.db.execute("PRAGMA wal_autocheckpoint=0")
    store.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    event = sign_event(member_key, 1, "hidden")
    store.add_event(event)
    store.set_hidden(event["id"], True)
    banned = public_key(new_key())
    store.ban_key(banned)
    assert Path(store.path + "-wal").stat().st_size > 0

    target = tmp_path / "my backup.db"
    result = subprocess.run(
        [sys.executable, "-m", "chaupal.backup", str(target)],
        env={**os.environ, "CHAUPAL_DB": store.path},
        capture_output=True,
        text=True,
        check=True,
    )
    assert "events=1, members=1" in result.stdout
    assert not Path(f"{target}-wal").exists()
    assert not Path(f"{target}-shm").exists()
    with closing(Store(str(target))) as restored:
        assert restored.db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert restored.has_event(event["id"])
        assert restored.is_hidden(event["id"])
        assert restored.is_banned(banned)
        assert restored.member_by_handle("meera")["pubkey"] == public_key(member_key)


@pytest.fixture
def burst(store, member_key):
    # More than one backup step, so we can interleave writes without a timing race.
    events = [sign_event(member_key, 1, f"{i} " + "x" * 16000) for i in range(64)]
    for event in events:
        assert store.add_event(event)
    return {event["id"] for event in events}


def test_writes_during_backup_do_not_move_the_snapshot(store, member_key, burst, tmp_path):
    target = tmp_path / "backup.db"
    added = []

    def post(status, remaining, total):
        if remaining:
            assert not target.exists()
            event = sign_event(member_key, 1, f"new {len(added)}")
            assert store.add_event(event)
            added.append(event["id"])

    assert backup(Path(store.path), target, progress=post) == (len(burst), 1)
    assert added and all(store.has_event(key) for key in added)
    with closing(Store(str(target))) as restored:
        assert {row[0] for row in restored.db.execute("SELECT id FROM events")} == burst


def test_interrupted_copy_never_appears_finished(store, burst, tmp_path):
    target = tmp_path / "backup.db"

    def interrupt(status, remaining, total):
        assert 0 < remaining < total
        raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        backup(Path(store.path), target, progress=interrupt)
    assert not target.exists()
    assert not list(tmp_path.glob(".chaupal-backup-*"))
    assert backup(Path(store.path), target) == (len(burst), 1)


@pytest.mark.parametrize("suffix", ["", "-wal", "-shm", "-journal", ".partial"])
def test_existing_file_is_untouched(store, tmp_path, suffix):
    target = tmp_path / "backup.db"
    existing = tmp_path / ("backup.db" + suffix)
    existing.write_bytes(b"keep me")
    with pytest.raises(FileExistsError):
        backup(Path(store.path), target)
    assert existing.read_bytes() == b"keep me"
    if suffix:
        assert not target.exists()


def test_target_created_during_copy_wins(store, tmp_path):
    target = tmp_path / "backup.db"

    def competing_backup(status, remaining, total):
        if not remaining:
            target.write_bytes(b"winner")

    with pytest.raises(FileExistsError):
        backup(Path(store.path), target, progress=competing_backup)
    assert target.read_bytes() == b"winner"


@pytest.fixture
def no_links(monkeypatch):
    def unsupported(src, dst):
        raise PermissionError(errno.EPERM, "Hard links unavailable")

    monkeypatch.setattr(os, "link", unsupported)


def test_backup_without_hard_links(store, member_key, tmp_path, no_links):
    event = sign_event(member_key, 1, "on a removable drive")
    store.add_event(event)
    target = tmp_path / "backup.db"
    assert backup(Path(store.path), target) == (1, 1)
    assert not Path(f"{target}.partial").exists()
    with closing(Store(str(target))) as restored:
        assert restored.has_event(event["id"])
        assert restored.db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"


def test_fallback_does_not_overwrite_a_concurrent_backup(store, tmp_path, monkeypatch):
    target = tmp_path / "backup.db"

    def competing_writer(src, dst):
        dst.write_bytes(b"winner")
        raise PermissionError(errno.EPERM, "Hard links unavailable")

    monkeypatch.setattr(os, "link", competing_writer)
    with pytest.raises(FileExistsError):
        backup(Path(store.path), target)
    assert target.read_bytes() == b"winner"
    assert not Path(f"{target}.partial").exists()


@pytest.mark.parametrize("error", [KeyboardInterrupt(), OSError(errno.ENOSPC, "Disk full")])
def test_unfinished_fallback_is_removed(store, tmp_path, no_links, monkeypatch, error):
    target = tmp_path / "backup.db"
    marker = Path(f"{target}.partial")

    def interrupt(src, dst):
        dst.write(src.read(100))
        assert marker.exists()
        raise error

    monkeypatch.setattr(shutil, "copyfileobj", interrupt)
    with pytest.raises(type(error)) as raised:
        backup(Path(store.path), target)
    assert raised.value is error
    assert not target.exists()
    assert not marker.exists()
    assert not list(tmp_path.glob(".chaupal-backup-*"))


def test_missing_or_empty_source_is_not_a_successful_backup(tmp_path):
    source, target = tmp_path / "missing.db", tmp_path / "backup.db"
    with pytest.raises(sqlite3.Error):
        backup(source, target)
    assert not source.exists()
    source.touch()
    with pytest.raises(sqlite3.Error):
        backup(source, target)
    assert not target.exists()


def test_failed_integrity_check_never_publishes(store, tmp_path):
    # Create a real constraint violation that Store can open but integrity_check detects.
    with store.db:
        store.db.execute("CREATE TABLE extra (n INTEGER CHECK (n > 0))")
        store.db.execute("PRAGMA ignore_check_constraints=ON")
        store.db.execute("INSERT INTO extra VALUES (0)")
    target = tmp_path / "backup.db"
    with pytest.raises(sqlite3.DatabaseError, match="integrity check failed"):
        backup(Path(store.path), target)
    assert not target.exists()
