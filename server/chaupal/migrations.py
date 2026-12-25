"""Every change to the database's tables, indexes and columns, in order.

`Store` runs the ones a database is missing when it opens it. SQLite's `user_version` is the
number of the last one it ran. To change the schema, add a migration at the end of `MIGRATIONS`:
"Changing the database" in CONTRIBUTING.md has the rules, because old and new relay processes
share the file while a relay is being upgraded.

    python -m chaupal.migrations --check    # say whether this code can use the database
    python -m chaupal.migrations            # upgrade it now
"""

import argparse
import json
import logging
import secrets
import sqlite3
import sys
import time
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from typing import NamedTuple

from .config import Settings
from .events import expires_at, replacement_key
from .filters import indexed_tags

log = logging.getLogger(__name__)

# How long to wait for another process that's upgrading the database. Longer than the wait for
# ordinary writes (BUSY_SECONDS in store.py), so processes that start together don't crash.
UPGRADE_WAIT_SECONDS = 60
# After this long, say what the process is waiting for.
QUIET_WAIT_SECONDS = 1
# Reports are private, so their tags are never indexed.
_REPORT_KIND = 1984


class DatabaseMismatch(sqlite3.DatabaseError):
    """This code can't use the database as it is. The message says what to do."""


class Migration(NamedTuple):
    name: str
    run: Callable[[sqlite3.Connection], None]
    # Old processes can't share the database once this has run, so all of them must stop first.
    needs_stop: bool = False


def _execute_all(db: sqlite3.Connection, sql: str) -> None:
    # Not executescript(): it commits first, and a migration has to be saved in one go.
    for statement in sql.split(";"):
        db.execute(statement)


# ------------------------------------------------------------------- migrations


def _index_replacements(db: sqlite3.Connection) -> None:
    _execute_all(
        db,
        """
        CREATE TABLE IF NOT EXISTS events (
            id TEXT PRIMARY KEY,
            pubkey TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            kind INTEGER NOT NULL,
            raw TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS events_created_at ON events (created_at);
        CREATE INDEX IF NOT EXISTS events_pubkey ON events (pubkey);
        CREATE INDEX IF NOT EXISTS events_kind ON events (kind);
        ALTER TABLE events ADD COLUMN replacement_key TEXT;
        CREATE UNIQUE INDEX events_replacement ON events (pubkey, kind, replacement_key)
            WHERE replacement_key IS NOT NULL;
        DELETE FROM events WHERE kind BETWEEN 20000 AND 29999
        """,
    )
    rows = db.execute(
        "SELECT raw FROM events WHERE kind IN (0, 3) OR kind BETWEEN 10000 AND 39999"
        " ORDER BY created_at DESC, id ASC"
    ).fetchall()
    for row in rows:
        event = json.loads(row[0])
        cursor = db.execute(
            "UPDATE OR IGNORE events SET replacement_key = ? WHERE id = ?",
            (replacement_key(event), event["id"]),
        )
        if not cursor.rowcount:
            db.execute("DELETE FROM events WHERE id = ?", (event["id"],))


def _index_tags(db: sqlite3.Connection) -> None:
    db.execute(
        """CREATE TABLE event_tags (
            event_id TEXT NOT NULL REFERENCES events(id)
                ON DELETE CASCADE ON UPDATE CASCADE,
            letter TEXT NOT NULL,
            value TEXT NOT NULL,
            tagged_at INTEGER NOT NULL,
            PRIMARY KEY (event_id, letter, value)
        ) WITHOUT ROWID"""
    )
    _fill_tags(db)
    db.execute("CREATE INDEX tags_lookup ON event_tags (letter, value, tagged_at DESC, event_id)")


def _fill_tags(db: sqlite3.Connection) -> None:
    """Index the tags of every event that has none in event_tags yet."""
    # Skip events with no tags at all without parsing them. A quote inside a post is escaped in
    # `raw`, so the text of a post can't match this.
    rows = db.execute(
        """SELECT raw FROM events WHERE kind != ? AND NOT instr(raw, '"tags": []')
           AND NOT EXISTS (SELECT 1 FROM event_tags WHERE event_id = events.id)""",
        (_REPORT_KIND,),
    ).fetchall()
    for row in rows:
        event = json.loads(row[0])
        db.executemany(
            "INSERT OR IGNORE INTO event_tags (event_id, letter, value, tagged_at)"
            " VALUES (?, ?, ?, ?)",
            [(event["id"], *tag, event["created_at"]) for tag in indexed_tags(event)],
        )


def _add_expirations(db: sqlite3.Connection) -> None:
    db.execute("ALTER TABLE events ADD COLUMN expires_at INTEGER")
    _fill_expirations(db)


def _fill_expirations(db: sqlite3.Connection) -> None:
    """Set expires_at from the event itself, wherever either of them has an expiration."""
    # Parse once on upgrade or write, never once per candidate in a tag query.
    rows = db.execute(
        "SELECT id, raw, expires_at FROM events"
        """ WHERE expires_at IS NOT NULL OR instr(raw, '"expiration"')"""
    ).fetchall()
    for event_id, raw, saved in rows:
        expiry = expires_at(json.loads(raw))
        if expiry != saved:
            db.execute("UPDATE events SET expires_at = ? WHERE id = ?", (expiry, event_id))


def _index_trending_tags(db: sqlite3.Connection) -> None:
    db.execute(
        "CREATE INDEX IF NOT EXISTS tags_recent"
        " ON event_tags (letter, tagged_at DESC, value, event_id)"
    )


def _one_list(db: sqlite3.Connection) -> None:
    """Every table that modules used to create for themselves.

    A database can already have any of these, depending on the last code that opened it, so this
    is the one migration that uses IF NOT EXISTS and looks at what's there.
    """
    # Earlier workshop builds used the name that feedback owns now.
    columns = [row[1] for row in db.execute("PRAGMA table_info(registrations)")]
    if columns == ["seq", "workshop", "member", "revision", "active"]:
        db.execute("ALTER TABLE registrations RENAME TO workshop_registrations")
    _execute_all(
        db,
        """
        -- Which migrations made this database, so one from an unmerged branch is noticed
        CREATE TABLE migrations (number INTEGER PRIMARY KEY, name TEXT NOT NULL);

        CREATE TABLE IF NOT EXISTS hidden_posts (id TEXT PRIMARY KEY);
        -- Reasons stay on this server, outside public events and peer snapshots.
        CREATE TABLE IF NOT EXISTS hide_reasons (id TEXT PRIMARY KEY, reason TEXT NOT NULL);

        -- Hidden replaceable events, by the author's slot, so a new version stays hidden.
        CREATE TABLE IF NOT EXISTS hidden_slots (
            pubkey TEXT NOT NULL,
            kind INTEGER NOT NULL,
            key TEXT NOT NULL,
            PRIMARY KEY (pubkey, kind, key)
        );

        CREATE TABLE IF NOT EXISTS members (
            pubkey TEXT PRIMARY KEY,
            handle TEXT NOT NULL UNIQUE,
            role TEXT NOT NULL,
            joined_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS reserved_handles (
            handle TEXT PRIMARY KEY NOT NULL
        );

        -- Each row is either a new event to send to subscribers, or a new visibility version
        -- after a post was hidden or unhidden. Rows are deleted after a few minutes.
        CREATE TABLE IF NOT EXISTS feed (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            added_at REAL NOT NULL,
            event TEXT,
            visibility TEXT
        );

        -- When each key last posted, for the rate limit. Every process counts from here, so a
        -- key gets the same limit whichever process it posts through. Rows older than a minute
        -- go.
        CREATE TABLE IF NOT EXISTS recent_posts (
            pubkey TEXT NOT NULL,
            posted_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS recent_posts_pubkey ON recent_posts (pubkey, posted_at);
        CREATE INDEX IF NOT EXISTS recent_posts_posted_at ON recent_posts (posted_at);

        -- Small values every process shares, like the visibility version, and the last feed row
        -- deleted.
        CREATE TABLE IF NOT EXISTS relay_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        -- Institute sign-in. An institute account id is stored as an HMAC (see signin.py),
        -- never as it came from the provider, and each account links to one key, and each key to
        -- one account.
        CREATE TABLE IF NOT EXISTS linked_accounts (
            account TEXT PRIMARY KEY,
            pubkey TEXT NOT NULL UNIQUE,
            linked_at INTEGER NOT NULL
        );

        -- A sign-in that has started: its state, and the PKCE verifier that goes with it.
        CREATE TABLE IF NOT EXISTS pending_sign_ins (
            state TEXT PRIMARY KEY,
            verifier TEXT NOT NULL,
            -- Hash of the login cookie set in the same browser that started the sign-in.
            binding TEXT NOT NULL,
            created_at REAL NOT NULL
        );

        -- A finished sign-in waiting for its join. Only the hash of the cookie value is kept.
        CREATE TABLE IF NOT EXISTS sign_ins (
            token_hash TEXT PRIMARY KEY,
            account TEXT NOT NULL,
            created_at REAL NOT NULL
        );

        -- Banned keys: they can't join or post. Their old posts stay until someone hides them.
        CREATE TABLE IF NOT EXISTS banned_keys (
            pubkey TEXT PRIMARY KEY,
            handle TEXT NOT NULL,
            -- The role the key had, so unbanning can say what to restore. Blank if it wasn't a
            -- member.
            role TEXT NOT NULL DEFAULT '',
            banned_at INTEGER NOT NULL
        );

        -- Private sign-ups (registrations.py)
        CREATE TABLE IF NOT EXISTS workshop_registrations (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            workshop TEXT NOT NULL,
            member TEXT NOT NULL,
            revision INTEGER NOT NULL,
            active INTEGER NOT NULL,
            UNIQUE(workshop, member)
        );
        CREATE INDEX IF NOT EXISTS queue_order ON workshop_registrations(workshop, active, seq);
        CREATE TABLE IF NOT EXISTS signup_tickets (
            ticket TEXT PRIMARY KEY, member TEXT, workshop TEXT, expires INTEGER
        );

        -- Anonymous feedback (feedback.py)
        CREATE TABLE IF NOT EXISTS registrations (
            pubkey TEXT PRIMARY KEY, commitment TEXT UNIQUE, event TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS boxes (
            id TEXT PRIMARY KEY, event TEXT, roster TEXT, root TEXT, closes INTEGER,
            closed INTEGER DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS answers (
            box TEXT, nullifier TEXT, answer TEXT, proof TEXT, moderation TEXT,
            PRIMARY KEY(box, nullifier)
        ) WITHOUT ROWID
        """,
    )
    db.executemany(
        "INSERT INTO migrations (number, name) VALUES (?, ?)",
        [(i, migration.name) for i, migration in enumerate(MIGRATIONS[:4], 1)],
    )
    db.execute(
        "INSERT OR IGNORE INTO relay_state (key, value) VALUES ('visibility', ?)",
        (secrets.token_hex(16),),
    )


def _repair_old_writes(db: sqlite3.Connection) -> None:
    """Fix posts that a process from before migrations 2 and 3 saved after they had run.

    It left the tags and the expiry out, and when it replaced an event, it kept the old ones.
    """
    db.execute(
        "DELETE FROM event_tags WHERE NOT EXISTS"
        " (SELECT 1 FROM events WHERE id = event_tags.event_id)"
    )
    _fill_tags(db)
    _fill_expirations(db)


# A migration's number is its place in this list, starting at 1. Only ever add to the end.
MIGRATIONS = [
    Migration("replacement keys", _index_replacements),
    Migration("tag index", _index_tags),
    Migration("expirations", _add_expirations),
    Migration("trending tags index", _index_trending_tags),
    Migration("one list of migrations", _one_list),
    Migration("repair tags and expirations", _repair_old_writes),
]
# The migration that adds the `migrations` table. Databases before it have no names to check.
_NAMED_SINCE = 5


# --------------------------------------------------------------------- running


def version_of(db: sqlite3.Connection) -> int:
    return db.execute("PRAGMA user_version").fetchone()[0]


def check(db: sqlite3.Connection) -> int:
    """Return the database's version. Raises DatabaseMismatch if this code doesn't know it."""
    version = version_of(db)
    if version > len(MIGRATIONS):
        raise DatabaseMismatch(
            f"the database is at version {version}, but this code only knows versions up to "
            f"{len(MIGRATIONS)}: a newer Chaupal has upgraded it. Update the code, or restore a "
            "backup made before the upgrade. Nothing was changed."
        )
    if version >= _NAMED_SINCE:
        try:
            names = dict(db.execute("SELECT number, name FROM migrations").fetchall())
        except sqlite3.OperationalError as error:
            if "no such table" not in str(error):
                raise
            names = {}
        for number, migration in enumerate(MIGRATIONS[:version], 1):
            if names.get(number) != migration.name:
                raise DatabaseMismatch(
                    f"migration {number} of this database is {names.get(number, 'unknown')!r}, "
                    f"but in this code it's {migration.name!r}. The database was probably used "
                    "with a branch that isn't merged. Go back to that branch, or use another "
                    "database (CHAUPAL_DB). Nothing was changed."
                )
    return version


def _is_empty(db: sqlite3.Connection) -> bool:
    return not db.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()


def _check_can_run(db: sqlite3.Connection, version: int) -> None:
    """Refuse migrations that old processes can't live with, unless no process can have it."""
    stops = [m.name for m in MIGRATIONS[version:] if m.needs_stop]
    if stops and not _is_empty(db):
        raise DatabaseMismatch(
            f"the database is at version {version}, and an upgrade ({', '.join(stops)}) can't "
            "run while other processes use it. Stop every relay process and sync job, make a "
            "backup, run `python -m chaupal.migrations`, then start them again. Nothing was "
            "changed."
        )


def _is_locked(error: sqlite3.OperationalError) -> bool:
    return "locked" in str(error)


def _take_write_lock(db: sqlite3.Connection) -> None:
    """Wait for any other process that's upgrading, much longer than for an ordinary write."""
    try:
        db.execute(f"PRAGMA busy_timeout = {int(QUIET_WAIT_SECONDS * 1000)}")
        db.execute("BEGIN IMMEDIATE")
        return
    except sqlite3.OperationalError as error:
        if not _is_locked(error):
            raise
    log.warning("Waiting for another process, which may be upgrading the database.")
    try:
        db.execute(f"PRAGMA busy_timeout = {int(UPGRADE_WAIT_SECONDS * 1000)}")
        db.execute("BEGIN IMMEDIATE")
    except sqlite3.OperationalError as error:
        if not _is_locked(error):
            raise
        raise sqlite3.OperationalError(
            f"database is locked: another process has been writing for {UPGRADE_WAIT_SECONDS} "
            "seconds. If it's upgrading the database, start this one again when it's done."
        ) from error


def _run(db: sqlite3.Connection, number: int) -> None:
    migration = MIGRATIONS[number - 1]
    migration.run(db)
    if not db.in_transaction:
        raise RuntimeError(
            f"migration {number} ({migration.name}) ended its transaction, so a crash could "
            "leave it half done. Don't use executescript() or commit() in a migration."
        )
    if number >= _NAMED_SINCE:
        db.execute("INSERT INTO migrations (number, name) VALUES (?, ?)", (number, migration.name))
    db.execute(f"PRAGMA user_version = {number}")


def migrate(db: sqlite3.Connection, *, everything_stopped: bool = False) -> None:
    """Bring the database up to date. Safe for several processes to call at once.

    One process runs each migration, saved together with its number, while the others wait. An
    up-to-date database isn't written to or locked.
    """
    if check(db) == len(MIGRATIONS):
        return
    (busy_timeout,) = db.execute("PRAGMA busy_timeout").fetchone()
    try:
        while True:
            with db:
                _take_write_lock(db)
                # Another process may have done some of it while this one waited.
                version = check(db)
                if version == len(MIGRATIONS):
                    return
                if not everything_stopped:
                    _check_can_run(db, version)
                if _is_empty(db):
                    # In one go, so no other process sees a new database half made.
                    for number in range(1, len(MIGRATIONS) + 1):
                        _run(db, number)
                    return
                started = time.monotonic()
                _run(db, version + 1)
            log.warning(
                "Upgraded the database to version %d (%s) in %.1f s.",
                version + 1,
                MIGRATIONS[version].name,
                time.monotonic() - started,
            )
    finally:
        db.execute(f"PRAGMA busy_timeout = {busy_timeout}")


# ---------------------------------------------------------------- command line


def _take_whole_database(db: sqlite3.Connection) -> None:
    """Make sure no other process has the database open, and keep it that way until db closes.

    SQLite only lets a database leave WAL when nothing else has it open, even an idle process.
    """
    try:
        db.execute("PRAGMA journal_mode = DELETE").fetchone()
        db.execute("PRAGMA locking_mode = EXCLUSIVE").fetchone()
        db.execute("BEGIN EXCLUSIVE")
        db.execute("COMMIT")
        (mode,) = db.execute("PRAGMA journal_mode").fetchone()
    except sqlite3.OperationalError as error:
        if not _is_locked(error):
            raise
        mode = "locked"
    if mode != "delete":
        raise DatabaseMismatch(
            "another process still has the database open. Stop every relay process and sync job, "
            "then run this again. Nothing was changed."
        )


def _describe(db: sqlite3.Connection) -> str:
    version = check(db)
    if version == len(MIGRATIONS):
        return f"The database is at version {version}, which is current."
    _check_can_run(db, version)
    return (
        f"The database is at version {version}. The relay will upgrade it to version "
        f"{len(MIGRATIONS)} when it starts."
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Upgrade the database set by CHAUPAL_DB.")
    parser.add_argument(
        "--check",
        action="store_true",
        help="only say whether this code can use the database, without changing it",
    )
    args = parser.parse_args()
    path = Path(Settings.from_env().db_path)
    if not path.exists():
        print(f"There's no database at {path}. The relay makes one when it starts.")
        return 0 if args.check else 1
    uri = path.resolve().as_uri() + ("?mode=ro" if args.check else "?mode=rw")
    try:
        with closing(sqlite3.connect(uri, uri=True)) as db:
            if not args.check and check(db) < len(MIGRATIONS):
                db.execute("PRAGMA foreign_keys = ON")
                stop = any(m.needs_stop for m in MIGRATIONS[check(db) :])
                if stop:
                    _take_whole_database(db)
                migrate(db, everything_stopped=stop)
            print(_describe(db))
    except sqlite3.Error as error:
        print(f"Can't use {path}: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
