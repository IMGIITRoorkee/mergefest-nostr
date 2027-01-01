"""Upgrade the database once and gate worker startup on schema compatibility."""

import json
import secrets
import sqlite3
import sys
from collections.abc import Callable
from contextlib import closing
from dataclasses import dataclass, field

from .config import Settings
from .event_index import REPORT_KIND, expires_at, insert_tags, replacement_key


def _replacements(db: sqlite3.Connection) -> None:
    db.execute(
        """CREATE TABLE IF NOT EXISTS events (
            id TEXT PRIMARY KEY,
            pubkey TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            kind INTEGER NOT NULL,
            raw TEXT NOT NULL
        )"""
    )
    db.execute("ALTER TABLE events ADD COLUMN replacement_key TEXT")
    db.execute(
        "CREATE UNIQUE INDEX events_replacement ON events (pubkey, kind, replacement_key)"
        " WHERE replacement_key IS NOT NULL"
    )
    db.execute("DELETE FROM events WHERE kind BETWEEN 20000 AND 29999")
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


def _tags(db: sqlite3.Connection) -> None:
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
    for row in db.execute("SELECT raw FROM events WHERE kind != ?", (REPORT_KIND,)):
        insert_tags(db, json.loads(row[0]))
    db.execute("CREATE INDEX tags_lookup ON event_tags (letter, value, tagged_at DESC, event_id)")


def _expirations(db: sqlite3.Connection) -> None:
    db.execute("ALTER TABLE events ADD COLUMN expires_at INTEGER")
    rows = db.execute("""SELECT id, raw FROM events WHERE instr(raw, '"expiration"')""")
    for row in rows:
        db.execute(
            "UPDATE events SET expires_at = ? WHERE id = ?",
            (expires_at(json.loads(row[1])), row[0]),
        )


def _trending(db: sqlite3.Connection) -> None:
    db.execute(
        "CREATE INDEX IF NOT EXISTS tags_recent"
        " ON event_tags (letter, tagged_at DESC, value, event_id)"
    )


def _remaining_schema(db: sqlite3.Connection) -> None:
    # Workshop sign-ups briefly shared the name now used by anonymous feedback.
    columns = [row[1] for row in db.execute("PRAGMA table_info(registrations)")]
    if columns == ["seq", "workshop", "member", "revision", "active"]:
        db.execute("ALTER TABLE registrations RENAME TO workshop_registrations")

    db.execute("CREATE INDEX IF NOT EXISTS events_created_at ON events (created_at)")
    db.execute("CREATE INDEX IF NOT EXISTS events_pubkey ON events (pubkey)")
    db.execute("CREATE INDEX IF NOT EXISTS events_kind ON events (kind)")
    db.execute("CREATE TABLE IF NOT EXISTS hidden_posts (id TEXT PRIMARY KEY)")
    # Reasons stay on this server, outside public events and peer snapshots.
    db.execute(
        "CREATE TABLE IF NOT EXISTS hide_reasons (id TEXT PRIMARY KEY, reason TEXT NOT NULL)"
    )
    # Hidden replaceable events, by the author's slot, so a new version stays hidden.
    db.execute(
        """CREATE TABLE IF NOT EXISTS hidden_slots (
            pubkey TEXT NOT NULL,
            kind INTEGER NOT NULL,
            key TEXT NOT NULL,
            PRIMARY KEY (pubkey, kind, key)
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS members (
            pubkey TEXT PRIMARY KEY,
            handle TEXT NOT NULL UNIQUE,
            role TEXT NOT NULL,
            joined_at INTEGER NOT NULL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS reserved_handles (
            handle TEXT PRIMARY KEY NOT NULL
        )"""
    )
    # Each row is either a new event to send to subscribers, or a new visibility version after
    # a post was hidden or unhidden. Rows are deleted after a few minutes.
    db.execute(
        """CREATE TABLE IF NOT EXISTS feed (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            added_at REAL NOT NULL,
            event TEXT,
            visibility TEXT
        )"""
    )
    # When each key last posted, for the rate limit. Every process counts from here, so a key
    # gets the same limit whichever process it posts through. Rows older than a minute go.
    db.execute(
        """CREATE TABLE IF NOT EXISTS recent_posts (
            pubkey TEXT NOT NULL,
            posted_at REAL NOT NULL
        )"""
    )
    db.execute("CREATE INDEX IF NOT EXISTS recent_posts_pubkey ON recent_posts (pubkey, posted_at)")
    db.execute("CREATE INDEX IF NOT EXISTS recent_posts_posted_at ON recent_posts (posted_at)")
    # Small values every process shares: the visibility version, and the last feed row deleted.
    db.execute(
        """CREATE TABLE IF NOT EXISTS relay_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )"""
    )
    # Institute sign-in. An institute account id is stored as an HMAC (see signin.py), never as it
    # came from the provider, and each account links to one key, and each key to one account.
    db.execute(
        """CREATE TABLE IF NOT EXISTS linked_accounts (
            account TEXT PRIMARY KEY,
            pubkey TEXT NOT NULL UNIQUE,
            linked_at INTEGER NOT NULL
        )"""
    )
    # A sign-in that has started: its state, and the PKCE verifier that goes with it.
    db.execute(
        """CREATE TABLE IF NOT EXISTS pending_sign_ins (
            state TEXT PRIMARY KEY,
            verifier TEXT NOT NULL,
            -- Hash of the login cookie set in the same browser that started the sign-in.
            binding TEXT NOT NULL,
            created_at REAL NOT NULL
        )"""
    )
    # A finished sign-in waiting for its join. Only the hash of the cookie value is kept.
    db.execute(
        """CREATE TABLE IF NOT EXISTS sign_ins (
            token_hash TEXT PRIMARY KEY,
            account TEXT NOT NULL,
            created_at REAL NOT NULL
        )"""
    )
    # Banned keys: they can't join or post. Their old posts stay until someone hides them.
    db.execute(
        """CREATE TABLE IF NOT EXISTS banned_keys (
            pubkey TEXT PRIMARY KEY,
            handle TEXT NOT NULL,
            -- Role to restore after unbanning. Blank for a non-member.
            role TEXT NOT NULL DEFAULT '',
            banned_at INTEGER NOT NULL
        )"""
    )
    # Dismissed report targets: keeps the reporter pubkeys present at dismissal so a new report
    # from a different user brings the item back to pending review without losing history.
    db.execute(
        """CREATE TABLE IF NOT EXISTS dismissed_reports (
            target_key TEXT PRIMARY KEY,
            reporters TEXT NOT NULL,
            event_id TEXT NOT NULL DEFAULT ''
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS workshop_registrations (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            workshop TEXT NOT NULL,
            member TEXT NOT NULL,
            revision INTEGER NOT NULL,
            active INTEGER NOT NULL,
            UNIQUE(workshop, member)
        )"""
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS queue_order ON workshop_registrations(workshop, active, seq)"
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS signup_tickets (
            ticket TEXT PRIMARY KEY, member TEXT, workshop TEXT, expires INTEGER
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS registrations (
            pubkey TEXT PRIMARY KEY, commitment TEXT UNIQUE, event TEXT NOT NULL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS boxes (
            id TEXT PRIMARY KEY, event TEXT, roster TEXT, root TEXT,
            closes INTEGER, closed INTEGER DEFAULT 0
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS answers (
            box TEXT, nullifier TEXT, answer TEXT, proof TEXT, moderation TEXT,
            PRIMARY KEY(box,nullifier)
        ) WITHOUT ROWID"""
    )
    # NIP-09 deletion requests (#102) apply to individual posts and replaceable slots.
    db.execute(
        """CREATE TABLE IF NOT EXISTS deletions (
            event_id TEXT NOT NULL,
            pubkey TEXT NOT NULL,
            PRIMARY KEY (event_id, pubkey)
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS deleted_slots (
            pubkey TEXT NOT NULL,
            kind INTEGER NOT NULL,
            replacement_key TEXT NOT NULL,
            until INTEGER NOT NULL,
            PRIMARY KEY (pubkey, kind, replacement_key)
        )"""
    )
    db.execute(
        "INSERT OR IGNORE INTO relay_state (key, value) VALUES ('visibility', ?)",
        (secrets.token_hex(16),),
    )


# Earlier releases require an exact version match, even for additive changes.
FIRST_ROLLING_VERSION = 6


def _enable_rolling_upgrades(db: sqlite3.Connection) -> None:
    db.execute(
        "INSERT OR REPLACE INTO relay_state (key, value) VALUES ('min_worker_version', ?)",
        (str(FIRST_ROLLING_VERSION),),
    )


@dataclass(frozen=True)
class Migration:
    apply: Callable[[sqlite3.Connection], None]
    compatible: bool = field(kw_only=True)

    def __post_init__(self) -> None:
        if not isinstance(self.compatible, bool):
            raise TypeError("A migration must explicitly set compatible=True or compatible=False")


# Append only. Each position is the user_version after that step succeeds.
MIGRATIONS = (
    Migration(_replacements, compatible=False),
    Migration(_tags, compatible=False),
    Migration(_expirations, compatible=False),
    Migration(_trending, compatible=True),
    Migration(_remaining_schema, compatible=False),
    Migration(_enable_rolling_upgrades, compatible=False),
)
VERSION = len(MIGRATIONS)


class SchemaError(ValueError):
    """A process cannot safely use this database with its current code."""


class StopWorkersRequired(SchemaError):
    """The pending migrations require exclusive use of the database."""


def version(db: sqlite3.Connection) -> int:
    return db.execute("PRAGMA user_version").fetchone()[0]


def check_version(current: int) -> None:
    if current == VERSION:
        return
    if current < 0:
        raise SchemaError(f"Invalid database version {current}. Restore a valid backup.")
    if current > VERSION:
        action = "Update Chaupal or restore an older backup."
    else:
        action = "Run python -m chaupal.migrations before starting this release."
    raise SchemaError(f"Database version {current}, expected {VERSION}. {action}")


def minimum_worker_version(db: sqlite3.Connection, current: int) -> int:
    try:
        row = db.execute(
            "SELECT value FROM relay_state WHERE key = 'min_worker_version'"
        ).fetchone()
    except sqlite3.OperationalError as error:
        if "no such table" not in str(error):
            raise
        row = None
    value = row[0] if row else None
    if isinstance(value, str) and len(value) <= 10 and value.isascii() and value.isdecimal():
        minimum = int(value)
        if FIRST_ROLLING_VERSION <= minimum <= current:
            return minimum
    raise SchemaError(
        f"Database version {current} has no valid minimum worker version. "
        "Update Chaupal or restore a valid backup."
    )


def check_worker(db: sqlite3.Connection) -> None:
    # Read both values from the same snapshot before switching journal modes.
    with db:
        db.execute("BEGIN")
        current = version(db)
        if current < VERSION:
            check_version(current)
        minimum = minimum_worker_version(db, current)
        if VERSION < minimum:
            raise SchemaError(
                f"Database version {current} requires worker version {minimum} or later, "
                f"but this worker is version {VERSION}. Update Chaupal or restore an older backup."
            )


def upgrade(db: sqlite3.Connection, *, workers_stopped: bool = False) -> int:
    """Return the starting version. One writer owns the entire upgrade, including backfills."""
    current = version(db)
    if current >= VERSION:
        check_version(current)
        minimum_worker_version(db, current)
        return current
    db.execute("PRAGMA foreign_keys = ON")
    with db:
        db.execute("BEGIN IMMEDIATE")
        # Another command may have finished while this one waited for the lock.
        current = version(db)
        if current > VERSION or current < 0:
            check_version(current)
        if current >= FIRST_ROLLING_VERSION:
            minimum_worker_version(db, current)
        pending = MIGRATIONS[current:]
        if not workers_stopped and any(not step.compatible for step in pending):
            # A version-zero database can still have tables from an early release.
            if current or db.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone():
                raise StopWorkersRequired("Incompatible migration: stop all workers first.")
        for number, step in enumerate(pending, start=current + 1):
            step.apply(db)
            if number > FIRST_ROLLING_VERSION and not step.compatible:
                db.execute(
                    "UPDATE relay_state SET value = ? WHERE key = 'min_worker_version'",
                    (str(number),),
                )
            db.execute(f"PRAGMA user_version = {number}")
    return current


def migrate(path: str, *, workers_stopped: bool = False) -> int:
    # SQLite treats an empty filename as a temporary database.
    if not path:
        raise SchemaError("CHAUPAL_DB is empty. Set it to the relay database path.")
    with closing(sqlite3.connect(path, timeout=60)) as db:
        return upgrade(db, workers_stopped=workers_stopped)


def _run_command(path: str) -> int:
    try:
        return migrate(path)
    except StopWorkersRequired as warning:
        # The first attempt released the writer lock before we ask the operator.
        print(f"{path}: {warning}", file=sys.stderr)
        print(
            "Have you stopped workers, supervisors and other writers? [y/N] ",
            end="",
            file=sys.stderr,
            flush=True,
        )
        if sys.stdin.readline().strip().lower() not in {"y", "yes"}:
            raise SchemaError("Migration cancelled.") from None
        return migrate(path, workers_stopped=True)


def main() -> int:
    path = Settings.from_env().db_path
    try:
        previous = _run_command(path)
    except (sqlite3.Error, ValueError) as error:
        print(f"Migration failed for {path!r}: {error}", file=sys.stderr)
        return 1
    if previous == VERSION:
        print(f"{path}: Database already at version {VERSION}. Nothing to do.")
    else:
        print(f"{path}: Migrated database from version {previous} to {VERSION}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
