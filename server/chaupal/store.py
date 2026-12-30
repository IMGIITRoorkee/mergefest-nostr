"""Everything the relay saves, in one SQLite file: events and members.

Several relay processes can share the file. The `feed` table is how they hear about each
other's new events: every event that should go out to subscribers gets a row there, in the
same transaction that saves it, and each process reads the rows it hasn't seen yet (see
relay.py). Hiding or unhiding a post adds a row too, so every process can tell its feeds.
"""

import json
import re
import secrets
import sqlite3
import time
from collections.abc import Callable, Iterable
from contextlib import closing, nullcontext
from dataclasses import dataclass
from pathlib import Path

from . import registrations
from .events import HEX_64, MAX_INT, MIN_INT, is_int, is_text, parse_expiration
from .filters import is_tag_letter
from .handles import lookalike
from .polls import POLL, VOTE, Poll, referenced_poll
from .signin import SIGN_IN_SECONDS

COUNT_TIMEOUT_SECONDS = 0.25
ID_MODERATED_KINDS = (1, POLL)
REACTION_KIND = 7
REPORT_KIND = 1984
WORKSHOP_KIND = 31923
HOUSEKEEPING_BATCH_SIZE = 100
HOUSEKEEPING_LEASE_SECONDS = 30.0
HOUSEKEEPING_INTERVAL_SECONDS = 300.0
HOUSEKEEPING_VACUUM_PAGES = 100
HOUSEKEEPING_BUSY_SECONDS = 0.25
REPORT_TYPES = {"nudity", "malware", "profanity", "illegal", "spam", "impersonation", "other"}
# Profiles, long notices and calendar events can be replaced by a newer version, so a hide
# covers the author's slot for them, not one event id.
SLOT_KINDS = (0, 30023, 31922, 31923)
_HIDDEN_SLOT = (
    "EXISTS (SELECT 1 FROM hidden_slots h WHERE h.pubkey = events.pubkey"
    " AND h.kind = events.kind AND h.key = events.replacement_key)"
)

ROLES = ("student", "club", "bhawan", "department")
# NIP-05 allows a-z, 0-9, "-", "_" and "." before the @.
HANDLE = re.compile(r"^[a-z0-9._-]{3,30}$")

SCHEMA = """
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

CREATE TABLE IF NOT EXISTS expired_ids (id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS expired_slots (
    kind INTEGER, pubkey TEXT, replacement_key TEXT, created_at INTEGER, id TEXT,
    PRIMARY KEY (kind, pubkey, replacement_key)
) WITHOUT ROWID;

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

-- Each row is either a new event to send to subscribers, or a new visibility version after
-- a post was hidden or unhidden. Rows are deleted after a few minutes.
CREATE TABLE IF NOT EXISTS feed (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    added_at REAL NOT NULL,
    event TEXT,
    visibility TEXT
);

-- When each key last posted, for the rate limit. Every process counts from here, so a key
-- gets the same limit whichever process it posts through. Rows older than a minute go.
CREATE TABLE IF NOT EXISTS recent_posts (
    pubkey TEXT NOT NULL,
    posted_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS recent_posts_pubkey ON recent_posts (pubkey, posted_at);
CREATE INDEX IF NOT EXISTS recent_posts_posted_at ON recent_posts (posted_at);

-- Small values every process shares: the visibility version, and the last feed row deleted.
CREATE TABLE IF NOT EXISTS relay_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- Institute sign-in. An institute account id is stored as an HMAC (see signin.py), never as it
-- came from the provider, and each account links to one key, and each key to one account.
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
    -- The role the key had, so unbanning can say what to restore. Blank if it wasn't a member.
    role TEXT NOT NULL DEFAULT '',
    banned_at INTEGER NOT NULL
);

-- Dismissed report targets: keeps the reporter pubkeys present at dismissal so a new report
-- from a different user brings the item back to pending review without losing history.
CREATE TABLE IF NOT EXISTS dismissed_reports (
    target_key TEXT PRIMARY KEY,
    reporters TEXT NOT NULL,
    event_id TEXT NOT NULL DEFAULT ''
);

"""

# How long to wait for another process that is writing, before giving up.
BUSY_SECONDS = 5
# How long feed rows are kept. A process that hasn't read them by then has fallen behind.
FEED_KEEP_SECONDS = 5 * 60
# Switching a new database to WAL needs it to itself for a moment, and the busy timeout doesn't
# cover that. When several processes start together, they take turns.
WAL_TRIES = 50
WAL_RETRY_SECONDS = 0.1


def check_handle(handle: str) -> None:
    if not HANDLE.fullmatch(handle):
        raise ValueError("handle must be 3 to 30 characters: a-z, 0-9, '.', '_' or '-'")


_HEX_KEY = re.compile(r"[0-9a-f]{64}")


def parse_address(address: str) -> tuple[int, str, str] | None:
    """Split a NIP-01 address "kind:pubkey:d" for a profile, notice or calendar event.

    Returns None for anything else. Profiles (kind 0) have no d, so their d is ignored and
    always "". Only ASCII digits count as a kind, since int() rejects some characters that
    isdigit() accepts.
    """
    if not isinstance(address, str):
        return None
    parts = address.split(":", 2)
    if len(parts) != 3:
        return None
    kind_text, pubkey, d = parts
    if not (kind_text.isascii() and kind_text.isdigit()):
        return None
    kind = int(kind_text)
    if kind not in SLOT_KINDS or not _HEX_KEY.fullmatch(pubkey):
        return None
    if kind == 0:
        d = ""
    return kind, pubkey, d


def _replacement_key(event: dict) -> str | None:
    kind = event["kind"]
    if kind in (0, 3) or 10000 <= kind < 20000:
        return ""
    if 30000 <= kind < 40000:
        for tag in event["tags"]:
            if tag and tag[0] == "d":
                return tag[1] if len(tag) > 1 else ""
        return ""
    return None


def _expires_at(event: dict) -> int | None:
    # Keep NIP-40's first-tag and malformed-tag rules. Valid timestamps
    # can be wider than the integers accepted by the SQLite driver.
    expiration, _ = parse_expiration(event)
    return None if expiration is None else max(MIN_INT, min(expiration, MAX_INT))


@dataclass
class HousekeepingStats:
    expired_events: int = 0
    likes: int = 0
    votes: int = 0
    reports: int = 0
    hidden_posts: int = 0
    hide_reasons: int = 0
    workshop_registrations: int = 0
    signup_tickets: int = 0
    vacuum_steps: int = 0

    @property
    def total_events(self) -> int:
        return self.expired_events + self.likes + self.votes + self.reports

    def add(self, other: "HousekeepingStats") -> None:
        self.expired_events += other.expired_events
        self.likes += other.likes
        self.votes += other.votes
        self.reports += other.reports
        self.hidden_posts += other.hidden_posts
        self.hide_reasons += other.hide_reasons
        self.workshop_registrations += other.workshop_registrations
        self.signup_tickets += other.signup_tickets
        self.vacuum_steps += other.vacuum_steps


def _reaction_target_id(event: dict) -> str | None:
    """Per NIP-25, the target event id is the last non-empty 'e' tag."""
    for tag in reversed(event["tags"]):
        if len(tag) >= 2 and tag[0] == "e" and tag[1]:
            return tag[1]
    return None


def _was_expired(conn: sqlite3.Connection, target: str | None) -> bool:
    return bool(
        target and conn.execute("SELECT 1 FROM expired_ids WHERE id = ?", (target,)).fetchone()
    )


def _report_targets_expired(
    conn: sqlite3.Connection,
    report: dict,
    expired_ids: set[str] | None = None,
    expired_slots: set[tuple[int, str, str]] | None = None,
) -> bool:
    tags = [tag for tag in report["tags"] if len(tag) >= 2]
    target = next((tag for tag in tags if tag[0] == "e"), None)
    address = next((tag for tag in tags if tag[0] == "a"), None)
    slot = parse_address(address[1]) if address else None
    if slot:
        if expired_slots is not None and slot in expired_slots:
            return True
        kind, pubkey, d = slot
        live = conn.execute(
            "SELECT 1 FROM events WHERE pubkey = ? AND kind = ? AND replacement_key = ?",
            (pubkey, kind, d),
        ).fetchone()
        if live:
            return False
        if (
            expired_slots is None
            and conn.execute(
                "SELECT 1 FROM expired_slots WHERE kind=? AND pubkey=? AND replacement_key=?", slot
            ).fetchone()
        ):
            return True
    if not target:
        return False
    return target[1] in expired_ids if expired_ids is not None else _was_expired(conn, target[1])


class Store:
    def __init__(self, path: str, now: Callable[[], float] | None = None):
        self.path = path
        self.now = now or time.time
        # The feed and writes share one connection per relay process. Other
        # processes may be writing too, so wait for them instead of failing.
        # File-backed counts can use independent read-only connections off the relay loop.
        self.count_uri = (
            Path(path).resolve().as_uri() + "?mode=ro" if path and path != ":memory:" else None
        )
        self.db = sqlite3.connect(path, timeout=BUSY_SECONDS, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        try:
            self._use_wal()
            self.db.execute("PRAGMA foreign_keys = ON")
            self.db.executescript(SCHEMA)
            registrations.initialize(self.db)
            self._index_replacements()
            self._index_tags()
            self._backfill_expirations()
            self._index_trending_tags()
            self._index_expirations()
            with self.db:
                self.db.execute(
                    "INSERT OR IGNORE INTO relay_state VALUES ('visibility', ?)",
                    (secrets.token_hex(16),),
                )
        except Exception:
            self.db.close()
            raise

    def _use_wal(self) -> None:
        """Enable incremental auto-vacuum on new databases, then WAL mode."""
        for attempt in range(WAL_TRIES):
            try:
                page_count = self.db.execute("PRAGMA page_count").fetchone()[0]
                if page_count == 0:
                    self.db.execute("PRAGMA auto_vacuum = INCREMENTAL")
                self.db.execute("PRAGMA journal_mode=WAL")
                return
            except sqlite3.OperationalError as error:
                if "locked" not in str(error) or attempt == WAL_TRIES - 1:
                    raise
                time.sleep(WAL_RETRY_SECONDS)

    def _index_replacements(self) -> None:
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.db.execute("PRAGMA user_version").fetchone()[0] >= 1:
                return
            self.db.execute("ALTER TABLE events ADD COLUMN replacement_key TEXT")
            self.db.execute(
                "CREATE UNIQUE INDEX events_replacement ON events (pubkey, kind, replacement_key)"
                " WHERE replacement_key IS NOT NULL"
            )
            self.db.execute("DELETE FROM events WHERE kind BETWEEN 20000 AND 29999")
            rows = self.db.execute(
                "SELECT raw FROM events WHERE kind IN (0, 3) OR kind BETWEEN 10000 AND 39999"
                " ORDER BY created_at DESC, id ASC"
            ).fetchall()
            for row in rows:
                event = json.loads(row["raw"])
                cursor = self.db.execute(
                    "UPDATE OR IGNORE events SET replacement_key = ? WHERE id = ?",
                    (_replacement_key(event), event["id"]),
                )
                if not cursor.rowcount:
                    self.db.execute("DELETE FROM events WHERE id = ?", (event["id"],))
            self.db.execute("PRAGMA user_version = 1")

    def _index_tags(self) -> None:
        # Publish the table, its contents and the migration version atomically.
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.db.execute("PRAGMA user_version").fetchone()[0] >= 2:
                return
            self.db.execute(
                """CREATE TABLE event_tags (
                    event_id TEXT NOT NULL REFERENCES events(id)
                        ON DELETE CASCADE ON UPDATE CASCADE,
                    letter TEXT NOT NULL,
                    value TEXT NOT NULL,
                    tagged_at INTEGER NOT NULL,
                    PRIMARY KEY (event_id, letter, value)
                ) WITHOUT ROWID"""
            )
            for row in self.db.execute("SELECT raw FROM events WHERE kind != ?", (REPORT_KIND,)):
                self._insert_tags(json.loads(row["raw"]))
            self.db.execute(
                "CREATE INDEX tags_lookup ON event_tags (letter, value, tagged_at DESC, event_id)"
            )
            self.db.execute("PRAGMA user_version = 2")

    def _backfill_expirations(self) -> None:
        # Parse once on upgrade or write, never once per candidate in a tag query.
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.db.execute("PRAGMA user_version").fetchone()[0] >= 3:
                return
            self.db.execute("ALTER TABLE events ADD COLUMN expires_at INTEGER")
            rows = self.db.execute(
                """SELECT id, raw FROM events WHERE instr(raw, '"expiration"')"""
            )
            for row in rows:
                self.db.execute(
                    "UPDATE events SET expires_at = ? WHERE id = ?",
                    (_expires_at(json.loads(row["raw"])), row["id"]),
                )
            self.db.execute("PRAGMA user_version = 3")

    def _index_trending_tags(self) -> None:
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.db.execute("PRAGMA user_version").fetchone()[0] >= 4:
                return
            self.db.execute(
                "CREATE INDEX IF NOT EXISTS tags_recent"
                " ON event_tags (letter, tagged_at DESC, value, event_id)"
            )
            self.db.execute("PRAGMA user_version = 4")

    def _index_expirations(self) -> None:
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.db.execute("PRAGMA user_version").fetchone()[0] >= 5:
                return
            self.db.execute(
                "CREATE INDEX IF NOT EXISTS events_expires_at"
                " ON events (expires_at) WHERE expires_at IS NOT NULL"
            )
            self.db.execute("PRAGMA user_version = 5")

    def _insert_tags(self, event: dict) -> None:
        self.db.executemany(
            "INSERT OR IGNORE INTO event_tags VALUES (?, ?, ?, ?)",
            (
                (event["id"], tag[0], tag[1], event["created_at"])
                for tag in event["tags"]
                if len(tag) >= 2 and is_tag_letter(tag[0])
            ),
        )

    # ------------------------------------------------------------ housekeeping

    @staticmethod
    def _read_housekeeping_state(conn: sqlite3.Connection) -> dict:
        empty = {"owner": "", "lease_until": 0.0, "last_completed": 0.0}
        row = conn.execute("SELECT value FROM relay_state WHERE key = 'housekeeping'").fetchone()
        if not row:
            return empty
        try:
            data = json.loads(row[0])
        except ValueError:
            return empty
        if not isinstance(data, dict):
            return empty
        return {
            "owner": data["owner"] if isinstance(data.get("owner"), str) else "",
            "lease_until": float(data.get("lease_until", 0.0)),
            "last_completed": float(data.get("last_completed", 0.0)),
        }

    @staticmethod
    def _write_housekeeping_state(
        conn: sqlite3.Connection, owner: str, lease_until: float, last_completed: float
    ) -> None:
        conn.execute(
            "INSERT OR REPLACE INTO relay_state VALUES ('housekeeping', ?)",
            (
                json.dumps(
                    {
                        "owner": owner,
                        "lease_until": lease_until,
                        "last_completed": last_completed,
                    }
                ),
            ),
        )

    def claim_housekeeping_lease(
        self,
        owner: str,
        *,
        interval: float = HOUSEKEEPING_INTERVAL_SECONDS,
        lease_seconds: float = HOUSEKEEPING_LEASE_SECONDS,
        db: sqlite3.Connection | None = None,
    ) -> bool:
        """Take the housekeeping lease if nobody holds an active one and interval elapsed."""
        conn = db or self.db
        now = self.now()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            state = self._read_housekeeping_state(conn)
            if state["owner"] and state["owner"] != owner and state["lease_until"] > now:
                return False
            if (
                interval > 0
                and state["last_completed"] > 0
                and now - state["last_completed"] < interval
            ):
                return False
            self._write_housekeeping_state(
                conn, owner, now + lease_seconds, state["last_completed"]
            )
            return True

    def housekeep_batch(
        self,
        owner: str,
        *,
        batch_size: int = HOUSEKEEPING_BATCH_SIZE,
        lease_seconds: float = HOUSEKEEPING_LEASE_SECONDS,
        db: sqlite3.Connection | None = None,
    ) -> tuple[HousekeepingStats, bool]:
        """Delete one bounded batch of expired events and their dependent rows."""
        conn = db or self.db
        now = self.now()
        stats = HousekeepingStats()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            state = self._read_housekeeping_state(conn)
            if state["owner"] != owner:
                return stats, False
            self._write_housekeeping_state(
                conn, owner, now + lease_seconds, state["last_completed"]
            )
            expired_rows = conn.execute(
                "SELECT id, kind, pubkey, replacement_key, created_at FROM events"
                " WHERE expires_at IS NOT NULL AND expires_at <= ?"
                " ORDER BY expires_at ASC, id ASC LIMIT ?",
                (now, batch_size),
            ).fetchall()
            if not expired_rows:
                return stats, False

            expired_ids = [row["id"] for row in expired_rows]
            expired_id_set = set(expired_ids)
            expired_slots = {
                (row["kind"], row["pubkey"], row["replacement_key"])
                for row in expired_rows
                if row["kind"] in SLOT_KINDS and row["replacement_key"] is not None
            }
            placeholders = ", ".join("?" for _ in expired_ids)

            dep_likes: list[str] = []
            dep_votes: list[str] = []
            dep_reports: list[str] = []
            hit_cap = False

            def total_deps() -> int:
                return len(dep_likes) + len(dep_votes) + len(dep_reports)

            if total_deps() < batch_size:
                rows = conn.execute(
                    "SELECT DISTINCT e.id, e.raw FROM event_tags et"
                    " JOIN events e ON e.id = et.event_id"
                    f" WHERE et.letter = 'e' AND et.value IN ({placeholders}) AND e.kind = ?",
                    (*expired_ids, REACTION_KIND),
                )
                for row in rows:
                    if row["id"] in expired_id_set:
                        continue
                    if _reaction_target_id(json.loads(row["raw"])) in expired_id_set:
                        dep_likes.append(row["id"])
                        if total_deps() >= batch_size:
                            hit_cap = True
                            break

            if not hit_cap and total_deps() < batch_size:
                rows = conn.execute(
                    "SELECT DISTINCT e.id, e.raw FROM event_tags et"
                    " JOIN events e ON e.id = et.event_id"
                    f" WHERE et.letter = 'e' AND et.value IN ({placeholders}) AND e.kind = ?",
                    (*expired_ids, VOTE),
                )
                for row in rows:
                    if row["id"] in expired_id_set:
                        continue
                    if referenced_poll(json.loads(row["raw"])) in expired_id_set:
                        dep_votes.append(row["id"])
                        if total_deps() >= batch_size:
                            hit_cap = True
                            break

            if not hit_cap and total_deps() < batch_size:
                rows = conn.execute("SELECT id, raw FROM events WHERE kind = ?", (REPORT_KIND,))
                for row in rows:
                    if row["id"] in expired_id_set:
                        continue
                    if _report_targets_expired(
                        conn, json.loads(row["raw"]), expired_id_set, expired_slots
                    ):
                        dep_reports.append(row["id"])
                        if total_deps() >= batch_size:
                            hit_cap = True
                            break

            dep_ids = dep_likes + dep_votes + dep_reports
            if hit_cap or len(dep_ids) + len(expired_ids) > batch_size:
                dep_placeholders = ", ".join("?" for _ in dep_ids)
                conn.execute(f"DELETE FROM events WHERE id IN ({dep_placeholders})", dep_ids)
                stats.likes = len(dep_likes)
                stats.votes = len(dep_votes)
                stats.reports = len(dep_reports)
                return stats, True

            if dep_ids:
                dep_placeholders = ", ".join("?" for _ in dep_ids)
                conn.execute(f"DELETE FROM events WHERE id IN ({dep_placeholders})", dep_ids)
                stats.likes = len(dep_likes)
                stats.votes = len(dep_votes)
                stats.reports = len(dep_reports)

            stats.hidden_posts = conn.execute(
                f"DELETE FROM hidden_posts WHERE id IN ({placeholders})", expired_ids
            ).rowcount
            stats.hide_reasons = conn.execute(
                f"DELETE FROM hide_reasons WHERE id IN ({placeholders})", expired_ids
            ).rowcount

            workshops = [
                f"{row['kind']}:{row['pubkey']}:{row['replacement_key']}"
                for row in expired_rows
                if row["kind"] == WORKSHOP_KIND and row["replacement_key"]
            ]
            if workshops:
                stats.workshop_registrations, stats.signup_tickets = registrations.delete_workshops(
                    conn, workshops
                )

            # Remember targets and replacement order atomically with the deletion.
            conn.executemany(
                "INSERT OR IGNORE INTO expired_ids VALUES (?)", [(i,) for i in expired_ids]
            )
            conn.executemany(
                "INSERT OR REPLACE INTO expired_slots VALUES "
                "(:kind, :pubkey, :replacement_key, :created_at, :id)",
                [dict(row) for row in expired_rows if row["replacement_key"] is not None],
            )
            stats.expired_events = conn.execute(
                f"DELETE FROM events WHERE id IN ({placeholders})", expired_ids
            ).rowcount
            return stats, len(expired_rows) == batch_size

    def vacuum_step(
        self,
        owner: str,
        *,
        pages: int = HOUSEKEEPING_VACUUM_PAGES,
        lease_seconds: float = HOUSEKEEPING_LEASE_SECONDS,
        db: sqlite3.Connection | None = None,
    ) -> bool:
        """Reclaim up to `pages` free pages when auto_vacuum is INCREMENTAL."""
        pages = int(pages)
        if pages <= 0:
            raise ValueError("pages must be positive")
        conn = db or self.db
        if conn.execute("PRAGMA auto_vacuum").fetchone()[0] != 2:
            return False
        freelist_before = conn.execute("PRAGMA freelist_count").fetchone()[0]
        if freelist_before <= 0:
            return False
        now = self.now()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            state = self._read_housekeeping_state(conn)
            if state["owner"] != owner:
                return False
            self._write_housekeeping_state(
                conn, owner, now + lease_seconds, state["last_completed"]
            )
        conn.execute(f"PRAGMA incremental_vacuum({pages})").fetchall()
        freelist_after = conn.execute("PRAGMA freelist_count").fetchone()[0]
        return 0 < freelist_after < freelist_before

    def checkpoint_passive(self, db: sqlite3.Connection | None = None) -> None:
        """Passively checkpoint WAL frames so freed pages can truncate the database file."""
        conn = db or self.db
        conn.execute("PRAGMA wal_checkpoint(PASSIVE)")

    def finish_housekeeping_lease(
        self,
        owner: str,
        *,
        completed: bool = True,
        db: sqlite3.Connection | None = None,
    ) -> None:
        conn = db or self.db
        now = self.now()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            state = self._read_housekeeping_state(conn)
            if state["owner"] != owner:
                return
            last_completed = now if completed else state["last_completed"]
            self._write_housekeeping_state(conn, "", 0.0, last_completed)

    def housekeep(
        self,
        *,
        batch_size: int = HOUSEKEEPING_BATCH_SIZE,
        vacuum_pages: int = HOUSEKEEPING_VACUUM_PAGES,
        interval: float = 0.0,
        lease_seconds: float = HOUSEKEEPING_LEASE_SECONDS,
        owner: str | None = None,
        max_vacuum_steps: int = 200,
        db: sqlite3.Connection | None = None,
    ) -> HousekeepingStats | None:
        """Run one full housekeeping cycle synchronously, returning None if lease was skipped."""
        lease_owner = owner or secrets.token_hex(8)
        if not self.claim_housekeeping_lease(
            lease_owner, interval=interval, lease_seconds=lease_seconds, db=db
        ):
            return None
        stats = HousekeepingStats()
        completed = False
        try:
            more = True
            while more:
                batch_stats, more = self.housekeep_batch(
                    lease_owner, batch_size=batch_size, lease_seconds=lease_seconds, db=db
                )
                stats.add(batch_stats)
            for _ in range(max_vacuum_steps):
                had_more = self.vacuum_step(
                    lease_owner, pages=vacuum_pages, lease_seconds=lease_seconds, db=db
                )
                if had_more:
                    stats.vacuum_steps += 1
                else:
                    # Count the final step if it reclaimed remaining pages.
                    conn = db or self.db
                    if (
                        stats.total_events > 0
                        and conn.execute("PRAGMA auto_vacuum").fetchone()[0] == 2
                    ):
                        stats.vacuum_steps += 1
                    break
            if stats.vacuum_steps > 0:
                self.checkpoint_passive(db=db)
            completed = True
            return stats
        finally:
            self.finish_housekeeping_lease(lease_owner, completed=completed, db=db)

    def close(self) -> None:
        self.db.close()

    # ------------------------------------------------------------------ events

    def take_post_slot(self, pubkey: str, now: float, per_minute: int) -> bool:
        """Count a post by this key, unless it has posted `per_minute` times in the last minute.

        Returns whether it may post. The count and the new row happen in one write, so two
        processes can't both take the last slot.
        """
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self.db.execute("DELETE FROM recent_posts WHERE posted_at <= ?", (now - 60,))
            (count,) = self.db.execute(
                "SELECT COUNT(*) FROM recent_posts WHERE pubkey = ?", (pubkey,)
            ).fetchone()
            if count >= per_minute:
                return False
            self.db.execute("INSERT INTO recent_posts VALUES (?, ?)", (pubkey, now))
        return True

    def add_event(self, event: dict) -> bool:
        """Return whether this is a new event accepted by the store.

        New events also go in the feed, so every process sends them to its subscribers.
        Ephemeral events (20000 to 29999) only go in the feed, and reports never do.
        """
        with self.db:
            # Take the write lock now, so the feed's order is the order events were saved in.
            self.db.execute("BEGIN IMMEDIATE")
            if 20000 <= event["kind"] < 30000:
                self._add_to_feed(event=event)
                return True
            key = _replacement_key(event)
            # Both peer imports and local writes pass through this transaction.
            kind = event["kind"]
            if kind == REACTION_KIND and _was_expired(self.db, _reaction_target_id(event)):
                return False
            if kind == VOTE and _was_expired(self.db, referenced_poll(event)):
                return False
            if kind == REPORT_KIND and _report_targets_expired(self.db, event):
                return False
            if key is not None:
                previous = self.db.execute(
                    "SELECT created_at, id FROM expired_slots"
                    " WHERE kind=? AND pubkey=? AND replacement_key=?",
                    (kind, event["pubkey"], key),
                ).fetchone()
                if previous and (
                    event["created_at"] < previous["created_at"]
                    or (
                        event["created_at"] == previous["created_at"]
                        and event["id"] >= previous["id"]
                    )
                ):
                    return False
            registrations.check_capacity(self, event, key)
            cursor = self.db.execute(
                """
                INSERT OR IGNORE INTO events
                    (id, pubkey, created_at, kind, raw, replacement_key, expires_at)
                VALUES (:id, :pubkey, :created_at, :kind, :raw, :key, :expires_at)
                ON CONFLICT(pubkey, kind, replacement_key) WHERE replacement_key IS NOT NULL
                DO UPDATE SET id = excluded.id, created_at = excluded.created_at,
                              raw = excluded.raw, expires_at = excluded.expires_at
                WHERE excluded.created_at > events.created_at
                   OR (excluded.created_at = events.created_at AND excluded.id < events.id)
                """,
                {
                    **event,
                    "raw": json.dumps(event, ensure_ascii=False),
                    "key": key,
                    "expires_at": _expires_at(event),
                },
            )
            if not cursor.rowcount:
                return False
            if key is not None:
                # ON UPDATE moved the previous version's tags to the new ID.
                self.db.execute("DELETE FROM event_tags WHERE event_id = ?", (event["id"],))
            if event["kind"] != REPORT_KIND:
                self._insert_tags(event)
                self._add_to_feed(event=event)
        return True

    # -------------------------------------------------------------------- feed

    def _add_to_feed(self, event: dict | None = None, visibility: str | None = None) -> None:
        self.db.execute(
            "INSERT INTO feed (added_at, event, visibility) VALUES (?, ?, ?)",
            (time.time(), event and json.dumps(event, ensure_ascii=False), visibility),
        )

    def latest_seq(self) -> int:
        """The newest row in the feed, or 0."""
        row = self.db.execute("SELECT seq FROM sqlite_sequence WHERE name = 'feed'").fetchone()
        return row[0] if row else 0

    def feed_since(self, seq: int, limit: int = 1000) -> list[tuple[int, dict | None, str | None]]:
        """Feed rows after `seq`, oldest first: (seq, event, None) or (seq, None, visibility)."""
        rows = self.db.execute(
            "SELECT seq, event, visibility FROM feed WHERE seq > ? ORDER BY seq LIMIT ?",
            (seq, limit),
        )
        return [
            (row["seq"], row["event"] and json.loads(row["event"]), row["visibility"])
            for row in rows
        ]

    def prune_feed(self, keep_seconds: float = FEED_KEEP_SECONDS) -> None:
        """Delete old feed rows, and remember the last one deleted."""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT max(seq) FROM feed WHERE added_at < ?", (time.time() - keep_seconds,)
            ).fetchone()
            if row[0] is None:
                return
            self.db.execute("DELETE FROM feed WHERE seq <= ?", (row[0],))
            self.db.execute(
                "INSERT INTO relay_state VALUES ('pruned', ?)"
                " ON CONFLICT(key) DO UPDATE SET value = excluded.value"
                " WHERE CAST(excluded.value AS INTEGER) > CAST(relay_state.value AS INTEGER)",
                (str(row[0]),),
            )

    def pruned_upto(self) -> int:
        """Feed rows up to this one were deleted. A process that hadn't read them missed them."""
        row = self.db.execute("SELECT value FROM relay_state WHERE key = 'pruned'").fetchone()
        return int(row[0]) if row else 0

    def snapshot(self, filters: list[dict], max_limit: int) -> tuple[int, str, list[dict]]:
        """Saved events matching the filters, and the feed's newest row and the visibility
        version at that same moment. Events in the feed after that row aren't in the results,
        so a new subscription sends each event once: saved, or live from the feed."""
        # One read transaction sees the database as it was when it started, whatever other
        # processes write meanwhile.
        self.db.execute("BEGIN")
        try:
            seq = self.latest_seq()
            version = self.visibility_version()
            events = self.query(filters, max_limit)
        finally:
            self.db.commit()
        return seq, version, events

    def poll(self, poll_id: str) -> Poll | None:
        events = self.query([{"ids": [poll_id], "kinds": [POLL]}], 1)
        if not events:
            return None
        try:
            return Poll.parse(events[0])
        except ValueError:
            # Older relays stored arbitrary kind 1068 events.
            return None

    def poll_votes(self, poll_id: str):
        # Narrow the scan before decoding. Poll.choices checks the actual e tag.
        rows = self.db.execute(
            "SELECT raw FROM events WHERE kind = ? AND instr(raw, ?) > 0 "
            "AND id NOT IN (SELECT id FROM hidden_posts) ORDER BY created_at DESC, id ASC",
            (VOTE, poll_id),
        )
        for row in rows:
            yield json.loads(row["raw"])

    def has_event(self, event_id: str) -> bool:
        row = self.db.execute("SELECT 1 FROM events WHERE id = ?", (event_id,)).fetchone()
        return row is not None

    def query(self, filters: list[dict], max_limit: int) -> list[dict]:
        """Events matching any of the filters, newest first."""
        found: dict[str, dict] = {}
        for filter_ in filters:
            for row in self._query_rows(self.db, filter_, max_limit):
                event = json.loads(row["raw"])
                found[event["id"]] = event
        return sorted(found.values(), key=lambda e: (-e["created_at"], e["id"]))

    def _query_rows(
        self, db: sqlite3.Connection, filter_: dict, max_limit: int, *, ids_only: bool = False
    ) -> Iterable[sqlite3.Row]:
        sql, params = self._filter_sql(filter_, max_limit, ids_only=ids_only)
        return db.execute(sql, params)

    def _filter_sql(
        self, filter_: dict, max_limit: int | None = None, *, ids_only: bool = False
    ) -> tuple[str, list]:
        """Build a SELECT for REQ, negentropy or COUNT. Only REQ needs the event JSON."""
        limit = filter_.get("limit")
        if max_limit is not None:
            limit = min(filter_.get("limit", max_limit), max_limit)
        raw = "" if ids_only else ", raw"
        where = [
            "kind != ?",
            "id NOT IN (SELECT id FROM hidden_posts)",
            # Hidden replaceable events, by slot. Every query path uses this clause,
            # including the one that starts from the tag index.
            f"NOT {_HIDDEN_SLOT}",
        ]
        # Expired events must not consume a slot in any branch of the query.
        where.append("(expires_at IS NULL OR expires_at > ?)")
        params = [REPORT_KIND, self.now()]
        for field, column in (("ids", "id"), ("authors", "pubkey"), ("kinds", "kind")):
            if field in filter_:
                if not filter_[field]:
                    return f"SELECT created_at, id{raw} FROM events WHERE 0", []
                where.append(f"{column} IN ({', '.join('?' for _ in filter_[field])})")
                params.extend(filter_[field])
        tags = [(k[1:], v) for k, v in filter_.items() if k.startswith("#")]
        tags.sort(key=lambda pair: len(pair[1]))
        if limit == 0 or any(not values for _, values in tags):
            return f"SELECT created_at, id{raw} FROM events WHERE 0", []

        # For an author or ID lookup, probe the tag primary key for each candidate.
        # Otherwise merge the shortest list of ordered tag ranges, deduplicating
        # before LIMIT. Bound the number of UNION branches for long value lists.
        by_event = "authors" in filter_ or "ids" in filter_
        lead = tags.pop(0) if tags and not by_event and len(tags[0][1]) <= 16 else None
        # tags_lookup can stop at these bounds only on its own timestamp column.
        timestamp = "tagged_at" if lead else "created_at"
        if "since" in filter_:
            where.append(f"{timestamp} >= ?")
            params.append(filter_["since"])
        if "until" in filter_:
            where.append(f"{timestamp} <= ?")
            params.append(filter_["until"])

        for letter, values in tags:
            slots = ", ".join("?" for _ in values)
            if by_event:
                where.append(
                    "EXISTS (SELECT 1 FROM event_tags WHERE event_id = events.id "
                    f"AND letter = ? AND value IN ({slots}))"
                )
            else:
                where.append(
                    "id IN (SELECT event_id FROM event_tags "
                    f"WHERE letter = ? AND value IN ({slots}))"
                )
            params.extend([letter, *values])

        predicate = " AND ".join(where)
        if lead:
            letter, values = lead
            select = (
                f"SELECT tagged_at AS created_at, event_id AS id{raw} "
                "FROM event_tags JOIN events ON events.id = event_id "
                f"WHERE letter = ? AND value = ? AND {predicate}"
            )
            sql = " UNION ".join(select for _ in values)
            params = [arg for value in values for arg in (letter, value, *params)]
        else:
            sql = f"SELECT created_at, id{raw} FROM events WHERE {predicate}"
        if limit is not None:
            # Negentropy sorts the full set itself. Its scan cap only detects overflow.
            if not ids_only or "limit" in filter_:
                sql += " ORDER BY created_at DESC, id"
            sql += " LIMIT ?"
            params.append(limit)
        return sql, params

    def count(self, filters: list[dict]) -> int:
        """Count distinct visible events without the relay's delivery cap."""
        if not filters:
            return 0
        deadline = time.monotonic() + COUNT_TIMEOUT_SECONDS
        queries = []
        params = []
        for filter_ in filters:
            query, args = self._filter_sql(filter_, ids_only=True)
            # Each explicit limit applies before combining overlapping filters.
            queries.append(f"SELECT id FROM ({query})")
            params.extend(args)
        sql = "SELECT count(*) FROM (" + " UNION ".join(queries) + ")"

        if self.count_uri is None:
            # A private in-memory database cannot be opened from a second connection.
            return self._run_count(self.db, sql, params, deadline)
        with closing(sqlite3.connect(self.count_uri, uri=True, timeout=0)) as reader:
            return self._run_count(reader, sql, params, deadline)

    @staticmethod
    def _run_count(db: sqlite3.Connection, sql: str, params: list, deadline: float) -> int:
        try:
            db.set_progress_handler(lambda: time.monotonic() >= deadline, 1000)
            result = db.execute(sql, params).fetchone()[0]
            if time.monotonic() >= deadline:
                raise TimeoutError
            return result
        except sqlite3.OperationalError as exc:
            if time.monotonic() >= deadline:
                raise TimeoutError from exc
            raise
        finally:
            db.set_progress_handler(None, 0)

    def negentropy_items(self, filter_: dict, max_scan: int) -> list[tuple[int, bytes]]:
        items = []
        # File-backed scans run on a worker with its own connection, away from live writes.
        connection = (
            nullcontext(self.db)
            if self.path == ":memory:"
            else closing(sqlite3.connect(self.path, timeout=2))
        )
        with connection as db:
            if db is not self.db:
                db.row_factory = sqlite3.Row
                deadline = time.monotonic() + 10
                db.set_progress_handler(lambda: time.monotonic() > deadline, 10_000)
            for row in self._query_rows(db, filter_, max_scan + 1, ids_only=True):
                if len(items) == max_scan:
                    raise ValueError("too many events, narrow the filter")
                items.append((max(0, row[0]), bytes.fromhex(row[1])))
        return items

    def _hidden_slots(self) -> list[dict]:
        rows = self.db.execute(
            "SELECT pubkey, kind, key FROM hidden_slots ORDER BY pubkey, kind, key"
        )
        return [dict(row) for row in rows]

    def backup_snapshot(self, *, primary: bool = False) -> dict:
        if primary:
            with self.db:
                self.db.execute(
                    "INSERT OR IGNORE INTO relay_state VALUES ('instance', ?)",
                    (secrets.token_hex(16),),
                )
        with self.db:
            self.db.execute("BEGIN")
            key = "instance" if primary else "source"
            source = self.db.execute("SELECT value FROM relay_state WHERE key=?", (key,)).fetchone()
            private = self.db.execute(
                "SELECT raw FROM events WHERE (kind = ? OR id IN (SELECT id FROM hidden_posts)"
                f" OR {_HIDDEN_SLOT})"
                " AND (expires_at IS NULL OR expires_at > ?)"
                " ORDER BY id",
                (REPORT_KIND, self.now()),
            )
            return {
                "source": source[0] if source else None,
                "members": self.members(),
                "bans": [
                    dict(row)
                    for row in self.db.execute(
                        "SELECT pubkey, handle, role, banned_at FROM banned_keys ORDER BY pubkey"
                    )
                ],
                "reserved": self.reserved_handles(),
                "hidden": [
                    row[0] for row in self.db.execute("SELECT id FROM hidden_posts ORDER BY id")
                ],
                "hidden_slots": self._hidden_slots(),
                "private": [json.loads(row[0]) for row in private],
            }

    def apply_directory(self, snapshot: dict) -> None:
        source = snapshot["source"]
        if not isinstance(source, str) or not re.fullmatch("[0-9a-f]{32}", source):
            raise ValueError("invalid primary identifier")
        members, reserved, hidden = snapshot["members"], snapshot["reserved"], snapshot["hidden"]
        for member in members:
            check_handle(member["handle"])
            if member["role"] not in ROLES or not HEX_64.fullmatch(member["pubkey"]):
                raise ValueError("invalid member in backup snapshot")
            if not is_int(member["joined_at"]):
                raise ValueError("invalid join time")
        bans = snapshot["bans"]
        active = {member["pubkey"] for member in members}
        for ban in bans:
            if not HEX_64.fullmatch(ban["pubkey"]) or ban["pubkey"] in active:
                raise ValueError("invalid banned key in backup snapshot")
            if not is_int(ban["banned_at"]):
                raise ValueError("invalid ban time")
            # A key banned before it joined has no previous handle or role.
            if ban["handle"] != "" or ban["role"] != "":
                check_handle(ban["handle"])
                if ban["role"] not in ROLES:
                    raise ValueError("invalid banned role")
        for handle in reserved:
            check_handle(handle)
        if not all(HEX_64.fullmatch(key) for key in hidden):
            raise ValueError("invalid hidden ID")
        slots = snapshot["hidden_slots"]
        for slot in slots:
            if (
                not HEX_64.fullmatch(slot["pubkey"])
                or not is_int(slot["kind"])
                or slot["kind"] not in SLOT_KINDS
                or not is_text(slot["key"])
                or (slot["kind"] == 0 and slot["key"])
            ):
                raise ValueError("invalid hidden slot")

        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            previous = self.db.execute(
                "SELECT value FROM relay_state WHERE key='source'"
            ).fetchone()
            if previous and previous[0] != source:
                raise ValueError("primary database changed, check the source before restoring")
            if not previous and not members and self.members():
                raise ValueError("refusing to replace the roster from an empty primary")
            self.db.execute("INSERT OR IGNORE INTO relay_state VALUES ('source', ?)", (source,))
            self.db.execute("DELETE FROM members")
            self.db.executemany(
                "INSERT INTO members VALUES (:pubkey, :handle, :role, :joined_at)", members
            )
            registrations.release_departed(self.db)
            self.db.execute("DELETE FROM banned_keys")
            self.db.executemany(
                "INSERT INTO banned_keys (pubkey, handle, role, banned_at)"
                " VALUES (:pubkey, :handle, :role, :banned_at)",
                bans,
            )
            self.db.execute("DELETE FROM reserved_handles")
            self.db.executemany("INSERT INTO reserved_handles VALUES (?)", [(h,) for h in reserved])
            posts_changed = set(hidden) != {
                row[0] for row in self.db.execute("SELECT id FROM hidden_posts")
            }
            slots_changed = slots != self._hidden_slots()
            if posts_changed:
                self.db.execute("DELETE FROM hidden_posts")
                self.db.executemany("INSERT INTO hidden_posts VALUES (?)", [(h,) for h in hidden])
                self.db.execute(
                    "DELETE FROM hide_reasons WHERE id NOT IN (SELECT id FROM hidden_posts)"
                )
            if slots_changed:
                self.db.execute("DELETE FROM hidden_slots")
                self.db.executemany(
                    "INSERT INTO hidden_slots (pubkey, kind, key) VALUES (:pubkey, :kind, :key)",
                    slots,
                )
            if posts_changed or slots_changed:
                self._visibility_changed()

    def allow_import(self, count: int, limit: int) -> bool:
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            now = time.time()
            row = self.db.execute("SELECT value FROM relay_state WHERE key='imports'").fetchone()
            times = [t for t in json.loads(row[0]) if t > now - 1] if row else []
            if len(times) + count > limit:
                return False
            self.db.execute(
                "INSERT OR REPLACE INTO relay_state VALUES ('imports', ?)",
                (json.dumps(times + [now] * count),),
            )
            return True

    def trending_tags(self, *, days: int = 7, limit: int = 10) -> list[dict]:
        """Most-used #t tags in the last `days` days, ranked by distinct authors."""
        now = self.now()
        cutoff = int(now) - days * 24 * 60 * 60
        rows = self.db.execute(
            """
            SELECT LOWER(et.value) AS tag, COUNT(DISTINCT e.pubkey) AS count
            FROM event_tags et INDEXED BY tags_recent
            CROSS JOIN events e ON e.id = et.event_id
            WHERE et.letter = 't'
              AND et.tagged_at >= ?
              AND e.kind IN (1, 1068, 30023, 31922, 31923)
              AND e.id NOT IN (SELECT id FROM hidden_posts)
              AND NOT EXISTS (
                  SELECT 1 FROM hidden_slots h
                  WHERE h.pubkey = e.pubkey AND h.kind = e.kind AND h.key = e.replacement_key
              )
              AND e.pubkey NOT IN (SELECT pubkey FROM banned_keys)
              AND (e.expires_at IS NULL OR e.expires_at > ?)
            GROUP BY LOWER(et.value)
            ORDER BY count DESC, tag ASC
            LIMIT ?
            """,
            (cutoff, now, limit),
        ).fetchall()
        return [{"tag": row["tag"], "count": row["count"]} for row in rows]

    # --------------------------------------------------------------- moderation

    def is_hidden(self, post_id: str) -> bool:
        return (
            self.db.execute("SELECT 1 FROM hidden_posts WHERE id = ?", (post_id,)).fetchone()
            is not None
        )

    def is_event_hidden(self, event: dict) -> bool:
        """Whether a moderator hid this post, or the slot it belongs to."""
        if event["kind"] in ID_MODERATED_KINDS:
            return self.is_hidden(event["id"])
        if event["kind"] in SLOT_KINDS:
            return self._slot_hidden(event["pubkey"], event["kind"], _replacement_key(event))
        return False

    def _slot_hidden(self, pubkey: str, kind: int, key: str) -> bool:
        row = self.db.execute(
            "SELECT 1 FROM hidden_slots WHERE pubkey = ? AND kind = ? AND key = ?",
            (pubkey, kind, key),
        ).fetchone()
        return row is not None

    def visibility_version(self) -> str:
        """Changes whenever a post is hidden or unhidden, so the web app knows to reload."""
        return self.db.execute("SELECT value FROM relay_state WHERE key = 'visibility'").fetchone()[
            0
        ]

    def hidden_notices(self, pubkey: str) -> list[dict]:
        """Only the signed-in author's currently hidden posts, without their contents."""
        rows = self.db.execute(
            """SELECT e.id, e.created_at, r.reason
               FROM events e JOIN hidden_posts h ON h.id = e.id
               LEFT JOIN hide_reasons r ON r.id = e.id
               WHERE e.pubkey = ? AND (e.expires_at IS NULL OR e.expires_at > ?)
               ORDER BY e.created_at DESC, e.id""",
            (pubkey, self.now()),
        )
        return [dict(row) for row in rows]

    def set_hidden(self, post_id: str, hidden: bool, reason: str = "") -> bool:
        """Hide or restore a post, or the slot an event belongs to.

        Return False for unknown IDs and kinds that can't be hidden. Otherwise the visibility
        version changes, and the feed tells every process."""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT pubkey, kind, replacement_key FROM events WHERE id = ?", (post_id,)
            ).fetchone()
            if row is None:
                return False
            if row["kind"] in ID_MODERATED_KINDS:
                if hidden:
                    inserted = self.db.execute(
                        "INSERT OR IGNORE INTO hidden_posts VALUES (?)", (post_id,)
                    )
                    if inserted.rowcount and reason.strip():
                        self.db.execute(
                            "INSERT INTO hide_reasons VALUES (?, ?)", (post_id, reason.strip())
                        )
                else:
                    self.db.execute("DELETE FROM hidden_posts WHERE id = ?", (post_id,))
                    self.db.execute("DELETE FROM hide_reasons WHERE id = ?", (post_id,))
            elif row["kind"] in SLOT_KINDS:
                slot = (row["pubkey"], row["kind"], row["replacement_key"] or "")
                if hidden:
                    self.db.execute("INSERT OR IGNORE INTO hidden_slots VALUES (?, ?, ?)", slot)
                else:
                    self.db.execute(
                        "DELETE FROM hidden_slots WHERE pubkey = ? AND kind = ? AND key = ?", slot
                    )
            else:
                return False
            self._visibility_changed()
        return True

    def set_hidden_address(self, address: str, hidden: bool) -> bool:
        """Hide or restore a replaceable event by its address (kind:pubkey:d).

        Unlike a hide by event id, this still works after the author has published a new
        version, because the address doesn't change. False if the address isn't a slot kind,
        or nothing is saved there."""
        slot = parse_address(address)
        if slot is None:
            return False
        kind, pubkey, d = slot
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if not self.db.execute(
                "SELECT 1 FROM events WHERE pubkey = ? AND kind = ? AND replacement_key = ?",
                (pubkey, kind, d),
            ).fetchone():
                return False
            if hidden:
                self.db.execute(
                    "INSERT OR IGNORE INTO hidden_slots VALUES (?, ?, ?)", (pubkey, kind, d)
                )
            else:
                self.db.execute(
                    "DELETE FROM hidden_slots WHERE pubkey = ? AND kind = ? AND key = ?",
                    (pubkey, kind, d),
                )
            self._visibility_changed()
        return True

    def _visibility_changed(self) -> None:
        version = secrets.token_hex(16)
        self.db.execute("UPDATE relay_state SET value = ? WHERE key = 'visibility'", (version,))
        self._add_to_feed(visibility=version)

    def _group_reports(self) -> tuple[dict, dict, dict]:
        """Group valid reports by target key in one pass."""
        targets = {}
        reporters = {}
        reasons = {}
        rows = self.db.execute(
            "SELECT raw FROM events WHERE kind = ? ORDER BY created_at DESC, id",
            (REPORT_KIND,),
        )
        for row in rows:
            report = json.loads(row["raw"])
            tags = [tag for tag in report["tags"] if len(tag) >= 2]
            target = next((tag for tag in tags if tag[0] == "e"), None)
            address = next((tag for tag in tags if tag[0] == "a"), None)
            author = next((tag for tag in tags if tag[0] == "p"), None)
            if not author or not (target or address):
                continue
            reason = next(
                (
                    tag[2]
                    for tag in (target, address, author)
                    if tag and len(tag) >= 3 and tag[2] in REPORT_TYPES
                ),
                None,
            )
            if not reason:
                continue
            found = self._report_target(target, address)
            if found is None:
                continue
            key, event = found
            if event["pubkey"] != author[1]:
                continue
            targets[key] = event
            reporters.setdefault(key, set()).add(report["pubkey"])
            reasons.setdefault(key, set()).add(reason)
        return targets, reporters, reasons

    def reported_posts(self) -> list[dict]:
        """Newest reports first. Count a reporter once even across different reasons.

        A report on a post names its id. A report on a replaceable event also names
        its slot with an "a" tag (kind:pubkey:d), so it still counts after the author edits it,
        and the admin sees the latest version.
        """
        targets, reporters, reasons = self._group_reports()
        dismissed_rows = {
            row["target_key"]: (set(json.loads(row["reporters"])), row["event_id"])
            for row in self.db.execute(
                "SELECT target_key, reporters, event_id FROM dismissed_reports"
            )
        }
        results = []
        for key, keys in reporters.items():
            target_str = (
                f"slot:{key[2]}:{key[1]}:{key[3]}" if key[0] == "slot" else f"post:{key[1]}"
            )
            hidden = self.is_event_hidden(targets[key])
            dismissed_by, dismissed_event_id = dismissed_rows.get(target_str, (set(), ""))
            is_dismissed = (
                not hidden
                and bool(dismissed_by)
                and keys.issubset(dismissed_by)
                and dismissed_event_id == targets[key]["id"]
            )
            results.append(
                {
                    "post": targets[key],
                    "hidden": hidden,
                    "reporter_count": len(keys),
                    "reasons": sorted(reasons[key]),
                    **({"dismissed": True} if is_dismissed else {}),
                    # Replaceable events are hidden by this address, so a hide still
                    # works after the author publishes a new version.
                    **({"address": f"{key[2]}:{key[1]}:{key[3]}"} if key[0] == "slot" else {}),
                }
            )
        return results

    def dismiss_post(self, post_id: str) -> bool:
        return self._dismiss_target(("post", post_id))

    def dismiss_slot(self, address: str) -> bool:
        slot = parse_address(address)
        if not slot:
            return False
        kind, pubkey, d = slot
        return self._dismiss_target(("slot", pubkey, kind, d))

    def _dismiss_target(self, target_key: tuple) -> bool:
        targets, reporters, _ = self._group_reports()
        if target_key not in reporters:
            return False
        target_str = (
            f"slot:{target_key[2]}:{target_key[1]}:{target_key[3]}"
            if target_key[0] == "slot"
            else f"post:{target_key[1]}"
        )
        with self.db:
            self.db.execute(
                """
                INSERT INTO dismissed_reports (target_key, reporters, event_id)
                VALUES (?, ?, ?)
                ON CONFLICT(target_key) DO UPDATE SET
                   reporters = excluded.reporters,
                   event_id = excluded.event_id
                """,
                (
                    target_str,
                    json.dumps(sorted(reporters[target_key])),
                    targets[target_key]["id"],
                ),
            )
        return True

    def _report_target(self, target, address) -> tuple[tuple, dict] | None:
        """The reported event, as it is now, and a key that's the same for every version.

        A report names its slot with an "a" tag. A bad address is ignored, so it can't stop the
        rest of the queue from loading, and the report falls back to its "e" tag if it has one.
        """
        slot = parse_address(address[1]) if address else None
        if slot:
            kind, pubkey, d = slot
            row = self.db.execute(
                "SELECT raw FROM events WHERE pubkey = ? AND kind = ? AND replacement_key = ?",
                (pubkey, kind, d),
            ).fetchone()
            if row:
                return ("slot", pubkey, kind, d), json.loads(row["raw"])
        if target:
            kinds = (*ID_MODERATED_KINDS, *SLOT_KINDS)
            placeholders = ", ".join("?" for _ in kinds)
            row = self.db.execute(
                f"SELECT raw FROM events WHERE id = ? AND kind IN ({placeholders})",
                (target[1], *kinds),
            ).fetchone()
            if row:
                event = json.loads(row["raw"])
                if event["kind"] in ID_MODERATED_KINDS:
                    return ("post", event["id"]), event
                return ("slot", event["pubkey"], event["kind"], _replacement_key(event)), event
        return None

    # ----------------------------------------------------------------- members

    def add_member(
        self, pubkey: str, handle: str, role: str = "student", *, check_protected: bool = False
    ) -> None:
        """Raises ValueError if the handle or role is wrong, or the handle or key is taken."""
        check_handle(handle)
        if role not in ROLES:
            raise ValueError(f"role must be one of: {', '.join(ROLES)}")
        with self.db:
            # Take the write lock before reading names so a concurrent add or reserve
            # command cannot change the result between the check and the insert.
            self.db.execute("BEGIN IMMEDIATE")
            self._insert_member(pubkey, handle, role, check_protected=check_protected)

    def _insert_member(
        self, pubkey: str, handle: str, role: str, *, check_protected: bool = False
    ) -> None:
        """Insert a member inside a transaction that already holds the write lock.

        Every way of joining goes through here, so a banned key is refused on all of them.
        """
        if self.is_banned(pubkey):
            raise ValueError("this key has been banned")
        if self.member_by_handle(handle):
            raise ValueError("that handle is taken")
        if self.member(pubkey):
            raise ValueError("that key is already a member")
        if check_protected:
            self._check_protected_handle(handle)
        self.db.execute(
            "INSERT INTO members (pubkey, handle, role, joined_at) VALUES (?, ?, ?, ?)",
            (pubkey, handle, role, int(time.time())),
        )

    # ----------------------------------------------------------------- sign-in

    def save_pending_sign_in(self, state: str, verifier: str, binding: str) -> None:
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self._forget_older_than("pending_sign_ins", SIGN_IN_SECONDS)
            self.db.execute(
                "INSERT INTO pending_sign_ins (state, verifier, binding, created_at) "
                "VALUES (?, ?, ?, ?)",
                (state, verifier, binding, time.time()),
            )

    def peek_pending_sign_in(self, state: str) -> tuple[str, str] | None:
        """The PKCE verifier and browser binding for this state, if it's still pending.

        Nothing is used up here, so a callback from the wrong browser doesn't spend the
        sign-in of the person who started it. Call forget_pending_sign_in() once it's used.
        """
        row = self.db.execute(
            "SELECT verifier, binding, created_at FROM pending_sign_ins WHERE state = ?", (state,)
        ).fetchone()
        if row is None or time.time() - row["created_at"] > SIGN_IN_SECONDS:
            return None
        return row["verifier"], row["binding"]

    def forget_pending_sign_in(self, state: str) -> None:
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self.db.execute("DELETE FROM pending_sign_ins WHERE state = ?", (state,))

    def sign_in_waiting(self, token_hash: str) -> bool:
        """Whether a finished sign-in is waiting to be used by this browser's cookie."""
        row = self.db.execute(
            "SELECT created_at FROM sign_ins WHERE token_hash = ?", (token_hash,)
        ).fetchone()
        return row is not None and time.time() - row["created_at"] <= SIGN_IN_SECONDS

    def save_sign_in(self, token_hash: str, account: str) -> None:
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self._forget_older_than("sign_ins", SIGN_IN_SECONDS)
            self.db.execute(
                "INSERT INTO sign_ins (token_hash, account, created_at) VALUES (?, ?, ?)",
                (token_hash, account, time.time()),
            )

    def _forget_older_than(self, table: str, seconds: float) -> None:
        # Only the fixed table names above reach this, never user input.
        self.db.execute(f"DELETE FROM {table} WHERE created_at < ?", (time.time() - seconds,))

    def join_with_sign_in(
        self, token_hash: str, pubkey: str, handle: str, *, check_protected: bool = True
    ) -> None:
        """Join as a student, linking the institute account the cookie proves to this key.

        The cookie is used up in the same transaction, so it can't be used twice, and if the
        join fails the cookie is left as it was. Only a student's key can be linked: the key
        of a club, bhawan or department is refused. Raises ValueError with a message for the
        person, and PermissionError if the sign-in isn't valid.
        """
        check_handle(handle)
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT account, created_at FROM sign_ins WHERE token_hash = ?", (token_hash,)
            ).fetchone()
            if row is None or time.time() - row["created_at"] > SIGN_IN_SECONDS:
                raise PermissionError("sign in with your institute account first")
            account = row["account"]

            member = self.member(pubkey)
            if member is not None and member["role"] != "student":
                # A club's key is shared and handed on, so it must never be tied to one
                # person's account. Raising here leaves the sign-in for their own key.
                raise ValueError(f"sign in from your own account, not the {member['role']}'s")

            linked = self.db.execute(
                "SELECT pubkey FROM linked_accounts WHERE account = ?", (account,)
            ).fetchone()
            if linked is not None and linked["pubkey"] != pubkey:
                raise ValueError("this institute account already has a key")
            key_owner = self.db.execute(
                "SELECT account FROM linked_accounts WHERE pubkey = ?", (pubkey,)
            ).fetchone()
            if key_owner is not None and key_owner["account"] != account:
                raise ValueError("this key is already linked to another institute account")

            if linked is None and key_owner is None and member is not None:
                # A member who joined before sign-in was required. Link their account to the key
                # they already hold, rather than making a second member with a new key.
                self.db.execute(
                    "INSERT INTO linked_accounts (account, pubkey, linked_at) VALUES (?, ?, ?)",
                    (account, pubkey, int(time.time())),
                )
                self.db.execute("DELETE FROM sign_ins WHERE token_hash = ?", (token_hash,))
                return

            self._insert_member(pubkey, handle, "student", check_protected=check_protected)
            if linked is None:
                self.db.execute(
                    "INSERT INTO linked_accounts (account, pubkey, linked_at) VALUES (?, ?, ?)",
                    (account, pubkey, int(time.time())),
                )
            self.db.execute("DELETE FROM sign_ins WHERE token_hash = ?", (token_hash,))

    def _check_protected_handle(self, handle: str) -> None:
        rows = self.db.execute(
            "SELECT handle FROM reserved_handles UNION "
            "SELECT handle FROM members WHERE role IN ('club', 'bhawan', 'department')"
        )
        if any(lookalike(handle, row["handle"]) for row in rows):
            raise ValueError("that handle is reserved or looks too similar to a protected handle")

    # ------------------------------------------------------------------- bans

    def is_banned(self, pubkey: str) -> bool:
        row = self.db.execute("SELECT 1 FROM banned_keys WHERE pubkey = ?", (pubkey,)).fetchone()
        return row is not None

    def banned(self) -> list[dict]:
        rows = self.db.execute(
            "SELECT pubkey, handle, role FROM banned_keys ORDER BY banned_at, pubkey"
        )
        return [dict(row) for row in rows]

    def ban_member(self, handle: str) -> None:
        """Ban a member's key: it's removed from the members, and can't join or post again."""
        check_handle(handle)
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT pubkey, role FROM members WHERE handle = ?", (handle,)
            ).fetchone()
            if row is None:
                raise ValueError("no member has that handle")
            self._ban(row["pubkey"], handle, row["role"])

    def ban_key(self, pubkey: str) -> None:
        """Ban a key by its public key, e.g. the author of a reported post."""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT handle, role FROM members WHERE pubkey = ?", (pubkey,)
            ).fetchone()
            if row is None:
                self._ban(pubkey, "", "")
            else:
                self._ban(pubkey, row["handle"], row["role"])

    def _ban(self, pubkey: str, handle: str, role: str) -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO banned_keys (pubkey, handle, role, banned_at) "
            "VALUES (?, ?, ?, ?)",
            (pubkey, handle, role, int(time.time())),
        )
        self.db.execute("DELETE FROM members WHERE pubkey = ?", (pubkey,))
        registrations.release_departed(self.db)

    def unban_handle(self, handle: str) -> str:
        """Lift a ban. Returns the role the key had, which isn't given back automatically."""
        check_handle(handle)
        with self.db:
            row = self.db.execute(
                "SELECT role FROM banned_keys WHERE handle = ?", (handle,)
            ).fetchone()
            if row is None:
                raise ValueError("no banned key has that handle")
            self.db.execute("DELETE FROM banned_keys WHERE handle = ?", (handle,))
            return row["role"]

    def unban_key(self, pubkey: str) -> str:
        with self.db:
            row = self.db.execute(
                "SELECT role FROM banned_keys WHERE pubkey = ?", (pubkey,)
            ).fetchone()
            if row is None:
                raise ValueError("that key isn't banned")
            self.db.execute("DELETE FROM banned_keys WHERE pubkey = ?", (pubkey,))
            return row["role"]

    # ------------------------------------------------------------ unlinking

    def unlink_handle(self, handle: str) -> None:
        """Free the institute account linked to a member's key, by the member's handle."""
        check_handle(handle)
        banned = self.db.execute(
            "SELECT pubkey FROM banned_keys WHERE handle = ?", (handle,)
        ).fetchone()
        if banned is not None:
            self.unlink_key(banned["pubkey"])  # raises: a banned key stays linked
        member = self.member_by_handle(handle)
        if member is None:
            raise ValueError("no member has that handle")
        self.unlink_key(member["pubkey"])

    def unlink_key(self, pubkey: str) -> None:
        """Free the institute account linked to this key, so its owner can join with a new one.

        For someone who lost their key: an admin checks who's asking, then runs this. The old
        member and handle stay as they are. A banned key stays linked: unlinking it would let
        the banned person join again with a new key through the same institute account.
        """
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.is_banned(pubkey):
                raise ValueError(
                    "that key is banned, so its institute account stays linked. "
                    "Unban it first if this person should be able to join again."
                )
            cursor = self.db.execute("DELETE FROM linked_accounts WHERE pubkey = ?", (pubkey,))
            if cursor.rowcount == 0:
                raise ValueError("no institute account is linked to that key")

    def remove_member(self, handle: str) -> None:
        check_handle(handle)
        with self.db:
            cursor = self.db.execute("DELETE FROM members WHERE handle = ?", (handle,))
            registrations.release_departed(self.db)
            if cursor.rowcount == 0:
                raise ValueError("no member has that handle")

    def rename_member(self, old_handle: str, new_handle: str) -> None:
        check_handle(old_handle)
        check_handle(new_handle)
        if old_handle == new_handle:
            raise ValueError("new handle must be different from the current handle")
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT pubkey FROM members WHERE handle = ?", (old_handle,)
            ).fetchone()
            if row is None:
                banned = self.db.execute(
                    "SELECT 1 FROM banned_keys WHERE handle = ?", (old_handle,)
                ).fetchone()
                if banned is not None:
                    raise ValueError("cannot rename a banned member")
                raise ValueError("no member has that handle")
            if self.is_banned(row["pubkey"]):
                raise ValueError("cannot rename a banned member")
            if self.member_by_handle(new_handle):
                raise ValueError("that handle is taken")
            protected = self.db.execute(
                "SELECT handle FROM reserved_handles UNION "
                "SELECT handle FROM members WHERE role IN ('club', 'bhawan', 'department') "
                "AND pubkey != ?",
                (row["pubkey"],),
            )
            if any(lookalike(new_handle, r["handle"]) for r in protected):
                raise ValueError(
                    "that handle is reserved or looks too similar to a protected handle"
                )
            self.db.execute(
                "UPDATE members SET handle = ? WHERE pubkey = ?",
                (new_handle, row["pubkey"]),
            )
            self.db.execute(
                "INSERT INTO reserved_handles (handle) VALUES (?) ON CONFLICT (handle) DO NOTHING",
                (old_handle,),
            )

    def reserve_handle(self, handle: str) -> None:
        check_handle(handle)
        with self.db:
            self.db.execute(
                "INSERT INTO reserved_handles (handle) VALUES (?) ON CONFLICT (handle) DO NOTHING",
                (handle,),
            )

    def reserved_handles(self) -> list[str]:
        rows = self.db.execute("SELECT handle FROM reserved_handles ORDER BY handle")
        return [row["handle"] for row in rows]

    def member(self, pubkey: str) -> dict | None:
        row = self.db.execute("SELECT * FROM members WHERE pubkey = ?", (pubkey,)).fetchone()
        return dict(row) if row else None

    def member_by_handle(self, handle: str) -> dict | None:
        row = self.db.execute("SELECT * FROM members WHERE handle = ?", (handle,)).fetchone()
        return dict(row) if row else None

    def members(self) -> list[dict]:
        rows = self.db.execute("SELECT * FROM members ORDER BY handle")
        return [dict(row) for row in rows]

    def unreserve_handle(self, handle: str) -> None:
        check_handle(handle)
        with self.db:
            cursor = self.db.execute("DELETE FROM reserved_handles WHERE handle = ?", (handle,))
            if cursor.rowcount == 0:
                raise ValueError("that handle is not reserved")
