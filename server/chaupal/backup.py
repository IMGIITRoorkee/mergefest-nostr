"""Back up the running Chaupal relay's SQLite database to a new file."""

import argparse
import os
import shutil
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from .config import Settings
from .migrations import MIGRATIONS, version_of


def _verify(path: Path) -> tuple[int, int]:
    # Not through Store, which would upgrade the copy. A backup made just before an upgrade has
    # to open with the old code too, and one of a newer database is still worth having.
    with closing(sqlite3.connect(path)) as db:
        # The relay uses WAL. Ensure the file we publish stands alone, then check it.
        db.execute("PRAGMA journal_mode=DELETE")
        events = db.execute("SELECT count(*) FROM events").fetchone()[0]
        members = db.execute("SELECT count(*) FROM members").fetchone()[0]
        result = db.execute("PRAGMA integrity_check").fetchone()
        if result != ("ok",):
            raise sqlite3.DatabaseError(f"integrity check failed: {result}")
    return events, members


def _publish(copy: Path, target: Path) -> None:
    try:
        os.link(copy, target)
        return
    except FileExistsError:
        raise
    except OSError:
        # FAT32 and exFAT, for example, cannot hard-link a verified snapshot.
        pass

    # A forced kill can bypass cleanup, so mark the non-atomic copy until it closes.
    marker = Path(f"{target}.partial")
    marker.touch(exist_ok=False)
    try:
        # Keep exclusive creation outside the cleanup handler. If another writer
        # won the race, we must neither truncate nor unlink its file.
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "wb") as dest, copy.open("rb") as src:
                shutil.copyfileobj(src, dest)
                dest.flush()
                os.fsync(dest.fileno())
        except BaseException:
            target.unlink(missing_ok=True)
            raise
    finally:
        marker.unlink()


def backup(source: Path, target: Path, *, progress=None) -> tuple[int, int]:
    """Copy one committed snapshot and return its event and member counts."""
    if os.path.lexists(target):
        raise FileExistsError(f"{target} already exists")

    # Keep the working file and any SQLite sidecars private and on the target filesystem.
    with TemporaryDirectory(dir=target.parent, prefix=".chaupal-backup-") as tmp:
        copy = Path(tmp) / "snapshot.db"
        copy.touch(mode=0o600)
        uri = source.absolute().as_uri() + "?mode=ro"
        with (
            closing(sqlite3.connect(uri, uri=True)) as live,
            closing(sqlite3.connect(copy)) as dest,
        ):
            # Pin a read snapshot so continuous WAL writes cannot restart the copy.
            # Check both tables, so an empty or unrelated file is never called a backup.
            live.execute("BEGIN")
            live.execute("SELECT id FROM events LIMIT 1").fetchone()
            live.execute("SELECT pubkey FROM members LIMIT 1").fetchone()
            live.backup(dest, pages=256, progress=progress)

        counts = _verify(copy)
        for suffix in ("-wal", "-shm", "-journal", ".partial"):
            if os.path.lexists(str(target) + suffix):
                raise FileExistsError(f"{target}{suffix} already exists")
        _publish(copy, target)
        return counts


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path, help="new backup filename")
    args = parser.parse_args()
    source = Path(Settings.from_env().db_path)
    try:
        events, members = backup(source, args.path)
        with closing(sqlite3.connect(args.path)) as db:
            version = version_of(db)
    except (OSError, sqlite3.Error) as error:
        print(f"Backup failed for {source}: {error}", file=sys.stderr)
        return 1
    print(f"Verified {args.path} (events={events}, members={members}, version={version})")
    if version > len(MIGRATIONS):
        print(
            f"It was made by a newer Chaupal: this code only knows versions up to "
            f"{len(MIGRATIONS)}, so restore it with the newer code."
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
