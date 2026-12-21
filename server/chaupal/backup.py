"""Back up the running Chaupal relay's SQLite database to a new file."""

import argparse
import os
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from .config import Settings
from .store import Store


def _verify(path: Path) -> tuple[int, int]:
    with closing(Store(str(path))) as store:
        events = store.db.execute("SELECT count(*) FROM events").fetchone()[0]
        members = store.db.execute("SELECT count(*) FROM members").fetchone()[0]

    # Store enables WAL. Ensure the file we publish stands alone, then check it.
    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA journal_mode=DELETE")
        result = db.execute("PRAGMA integrity_check").fetchone()
        if result != ("ok",):
            raise sqlite3.DatabaseError(f"integrity check failed: {result}")
    return events, members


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
            # Check both tables before Store has a chance to initialise an empty database.
            live.execute("BEGIN")
            live.execute("SELECT id FROM events LIMIT 1").fetchone()
            live.execute("SELECT pubkey FROM members LIMIT 1").fetchone()
            live.backup(dest, pages=256, progress=progress)

        counts = _verify(copy)
        for suffix in ("-wal", "-shm", "-journal"):
            if os.path.lexists(str(target) + suffix):
                raise FileExistsError(f"{target}{suffix} already exists")
        # Unlike rename on Unix, link fails if another process just created the target.
        os.link(copy, target)
        return counts


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path, help="new backup filename")
    args = parser.parse_args()
    source = Path(Settings.from_env().db_path)
    try:
        events, members = backup(source, args.path)
    except (OSError, sqlite3.Error) as error:
        print(f"Backup failed for {source}: {error}", file=sys.stderr)
        return 1
    print(f"Verified {args.path} (events={events}, members={members})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
