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

from .filters import matches
from .handles import lookalike

REPORT_KIND = 1984
REPORT_TYPES = {"nudity", "malware", "profanity", "illegal", "spam", "impersonation", "other"}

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

CREATE TABLE IF NOT EXISTS hidden_posts (id TEXT PRIMARY KEY);

CREATE TABLE IF NOT EXISTS members (
    pubkey TEXT PRIMARY KEY,
    handle TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL,
    joined_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reserved_handles (
    handle TEXT PRIMARY KEY NOT NULL
);
CREATE TABLE IF NOT EXISTS scheduled_events (
    id TEXT PRIMARY KEY, pubkey TEXT NOT NULL, publish_at INTEGER NOT NULL,
    raw TEXT NOT NULL, status TEXT NOT NULL, supersedes TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    claim_token TEXT, lease_expires_at INTEGER, retry_at INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS scheduled_due ON scheduled_events (status, publish_at);
CREATE INDEX IF NOT EXISTS scheduled_author ON scheduled_events (pubkey, status);

-- Each row is either a new event to send to subscribers, or a new visibility version after
-- a post was hidden or unhidden. Rows are deleted after a few minutes.
CREATE TABLE IF NOT EXISTS feed (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    added_at REAL NOT NULL,
    event TEXT,
    visibility TEXT
);

-- Small values every process shares: the visibility version, and the last feed row deleted.
CREATE TABLE IF NOT EXISTS relay_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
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


class Store:
    def __init__(self, path: str):
        # Each process runs the relay in one thread, so one connection is enough. Other
        # processes may be writing too, so wait for them instead of failing.
        self.db = sqlite3.connect(path, timeout=BUSY_SECONDS, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        try:
            self._use_wal()
            self.db.executescript(SCHEMA)
            self._upgrade_scheduled_events()
            self._index_replacements()
            with self.db:
                self.db.execute(
                    "INSERT OR IGNORE INTO relay_state VALUES ('visibility', ?)",
                    (secrets.token_hex(16),),
                )
        except Exception:
            self.db.close()
            raise

    def _use_wal(self) -> None:
        """WAL lets processes read while another one writes."""
        for attempt in range(WAL_TRIES):
            try:
                self.db.execute("PRAGMA journal_mode=WAL")
                return
            except sqlite3.OperationalError as error:
                if "locked" not in str(error) or attempt == WAL_TRIES - 1:
                    raise
                time.sleep(WAL_RETRY_SECONDS)

    def _upgrade_scheduled_events(self) -> None:
        columns = {row["name"] for row in self.db.execute("PRAGMA table_info(scheduled_events)")}
        with self.db:
            if "claim_token" not in columns:
                self.db.execute("ALTER TABLE scheduled_events ADD COLUMN claim_token TEXT")
            if "lease_expires_at" not in columns:
                self.db.execute("ALTER TABLE scheduled_events ADD COLUMN lease_expires_at INTEGER")
            if "retry_at" not in columns:
                self.db.execute(
                    "ALTER TABLE scheduled_events ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0"
                )
            if "attempts" not in columns:
                self.db.execute(
                    "ALTER TABLE scheduled_events ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0"
                )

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

    def close(self) -> None:
        self.db.close()

    # ------------------------------------------------------------------ events

    def add_event(self, event: dict) -> bool:
        """Return whether this is a new event accepted by the store.

        New events also go in the feed, so every process sends them to its subscribers.
        Ephemeral events (20000 to 29999) only go in the feed, and reports never do.
        """
        if self.db.in_transaction:
            return self._add_event_in_transaction(event)
        with self.db:
            # Take the write lock now, so the feed's order is the order events were saved in.
            self.db.execute("BEGIN IMMEDIATE")
            return self._add_event_in_transaction(event)

    def _add_event_in_transaction(self, event: dict) -> bool:
        if 20000 <= event["kind"] < 30000:
            self._add_to_feed(event=event)
            return True
        cursor = self.db.execute(
            """
            INSERT OR IGNORE INTO events (id, pubkey, created_at, kind, raw, replacement_key)
            VALUES (:id, :pubkey, :created_at, :kind, :raw, :key)
            ON CONFLICT(pubkey, kind, replacement_key) WHERE replacement_key IS NOT NULL
            DO UPDATE SET id = excluded.id, created_at = excluded.created_at, raw = excluded.raw
            WHERE excluded.created_at > events.created_at
               OR (excluded.created_at = events.created_at AND excluded.id < events.id)
            """,
            {
                **event,
                "raw": json.dumps(event, ensure_ascii=False),
                "key": _replacement_key(event),
            },
        )
        if cursor.rowcount == 1 and event["kind"] != REPORT_KIND:
            self._add_to_feed(event=event)
        return cursor.rowcount == 1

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

    def has_event(self, event_id: str) -> bool:
        row = self.db.execute("SELECT 1 FROM events WHERE id = ?", (event_id,)).fetchone()
        return row is not None

    def schedule_event(
        self,
        event: dict,
        publish_at: int,
        now: int,
        max_pending: int,
        supersedes: str | None = None,
    ) -> bool:
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.db.execute(
                "SELECT 1 FROM scheduled_events WHERE id=?", (event["id"],)
            ).fetchone():
                return False
            if supersedes is not None:
                previous = self.db.execute(
                    "UPDATE scheduled_events SET status='cancelled',updated_at=? "
                    "WHERE id=? AND pubkey=? AND status='pending'",
                    (now, supersedes, event["pubkey"]),
                )
                if previous.rowcount != 1:
                    raise ValueError("previous schedule is no longer cancellable")
            count = self.db.execute(
                "SELECT count(*) FROM scheduled_events WHERE pubkey=? AND status='pending'",
                (event["pubkey"],),
            ).fetchone()[0]
            if count >= max_pending:
                raise ValueError("pending schedule limit reached")
            self.db.execute(
                "INSERT INTO scheduled_events "
                "(id,pubkey,publish_at,raw,status,supersedes,created_at,updated_at) "
                "VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)",
                (
                    event["id"],
                    event["pubkey"],
                    publish_at,
                    json.dumps(event, ensure_ascii=False),
                    supersedes,
                    now,
                    now,
                ),
            )
            return True

    def scheduled_for_author(self, pubkey: str) -> list[dict]:
        return [
            dict(row)
            for row in self.db.execute(
                "SELECT id,pubkey,publish_at,status,supersedes,created_at,updated_at "
                "FROM scheduled_events WHERE pubkey=? ORDER BY publish_at",
                (pubkey,),
            )
        ]

    def scheduled_events_for_author(self, pubkey: str) -> list[dict]:
        return [
            {**dict(row), "event": json.loads(row["raw"])}
            for row in self.db.execute(
                "SELECT id,pubkey,publish_at,raw,status,supersedes,created_at,updated_at "
                "FROM scheduled_events WHERE pubkey=? ORDER BY publish_at",
                (pubkey,),
            )
        ]

    def cancel_schedule(self, event_id: str, pubkey: str, now: int) -> str:
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            cur = self.db.execute(
                "UPDATE scheduled_events SET status='cancelled',updated_at=? "
                "WHERE id=? AND pubkey=? AND status='pending'",
                (now, event_id, pubkey),
            )
            if cur.rowcount:
                return "cancelled"
            row = self.db.execute(
                "SELECT status FROM scheduled_events WHERE id=? AND pubkey=?", (event_id, pubkey)
            ).fetchone()
            return row["status"] if row else "missing"

    def claim_due_schedule(self, now: int, lease_seconds: int = 30) -> dict | None:
        """Atomically claim one due schedule and return its unique claim token."""
        import secrets

        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT * FROM scheduled_events WHERE status='pending' "
                "AND publish_at<=? AND retry_at<=? "
                "ORDER BY publish_at LIMIT 1",
                (now, now),
            ).fetchone()
            if not row:
                return None
            token = secrets.token_hex(16)
            self.db.execute(
                "UPDATE scheduled_events SET status='publishing',updated_at=?, "
                "claim_token=?,lease_expires_at=? "
                "WHERE id=? AND status='pending'",
                (now, token, now + lease_seconds, row["id"]),
            )
            return {
                **dict(row),
                "status": "publishing",
                "claim_token": token,
                "lease_expires_at": now + lease_seconds,
            }

    def recover_publishing_schedules(self, now: int) -> int:
        """Release only claims whose leases expired by the supplied UTC time."""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            cursor = self.db.execute(
                "UPDATE scheduled_events SET status='pending',claim_token=NULL, "
                "lease_expires_at=NULL WHERE status='publishing' AND lease_expires_at<=?",
                (now,),
            )
            return cursor.rowcount

    def renew_schedule_claim(
        self, event_id: str, claim_token: str, now: int, lease_seconds: int
    ) -> bool:
        with self.db:
            cursor = self.db.execute(
                "UPDATE scheduled_events SET lease_expires_at=?,updated_at=? "
                "WHERE id=? AND status='publishing' AND claim_token=? AND lease_expires_at>?",
                (now + lease_seconds, now, event_id, claim_token, now),
            )
            return cursor.rowcount == 1

    def retry_schedule_claim(self, event_id: str, claim_token: str, now: int) -> bool:
        """Release a transiently failed claim with bounded exponential retry delay."""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT attempts FROM scheduled_events WHERE id=? AND status='publishing' "
                "AND claim_token=?",
                (event_id, claim_token),
            ).fetchone()
            if row is None:
                return False
            delay = min(5 * (2 ** min(row["attempts"], 8)), 900)
            cursor = self.db.execute(
                "UPDATE scheduled_events SET status='pending',updated_at=?,claim_token=NULL,"
                "lease_expires_at=NULL,retry_at=?,attempts=attempts+1 "
                "WHERE id=? AND status='publishing' AND claim_token=?",
                (now, now + delay, event_id, claim_token),
            )
            return cursor.rowcount == 1

    def finish_schedule(self, event_id: str, status: str, now: int, claim_token: str) -> bool:
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT raw,status FROM scheduled_events WHERE id=? AND claim_token=?",
                (event_id, claim_token),
            ).fetchone()
            if not row:
                return False
            if row["status"] != "publishing" or status not in ("published", "rejected"):
                return False
            if status == "published":
                self.add_event(json.loads(row["raw"]))
            self.db.execute(
                "UPDATE scheduled_events SET status=?,updated_at=? "
                "WHERE id=? AND status='publishing' AND claim_token=?",
                (status, now, event_id, claim_token),
            )
            return self.db.execute("SELECT changes()").fetchone()[0] == 1

    def query(self, filters: list[dict], max_limit: int) -> list[dict]:
        """Events matching any of the filters, newest first."""
        found: dict[str, dict] = {}
        for filter_ in filters:
            for event in self._query_one(filter_, max_limit):
                found[event["id"]] = event
        return sorted(found.values(), key=lambda e: e["created_at"], reverse=True)

    def _query_one(self, filter_: dict, max_limit: int) -> list[dict]:
        # SQL narrows things down by id, author, kind and time. Tag filters ("#t" and so on)
        # are checked in Python afterwards by matches().
        where = ["kind != ?", "id NOT IN (SELECT id FROM hidden_posts)"]
        params = [REPORT_KIND]
        for field, column in (("ids", "id"), ("authors", "pubkey"), ("kinds", "kind")):
            if field in filter_:
                if not filter_[field]:
                    return []
                where.append(f"{column} IN ({', '.join('?' for _ in filter_[field])})")
                params.extend(filter_[field])
        if "since" in filter_:
            where.append("created_at >= ?")
            params.append(filter_["since"])
        if "until" in filter_:
            where.append("created_at <= ?")
            params.append(filter_["until"])

        sql = "SELECT raw FROM events WHERE " + " AND ".join(where)
        sql += " ORDER BY created_at DESC"

        limit = min(filter_.get("limit", max_limit), max_limit)
        results = []
        for row in self.db.execute(sql, params):
            if len(results) >= limit:
                break
            event = json.loads(row["raw"])
            if matches(filter_, event):
                results.append(event)
        return results

    # --------------------------------------------------------------- moderation

    def is_hidden(self, post_id: str) -> bool:
        return (
            self.db.execute("SELECT 1 FROM hidden_posts WHERE id = ?", (post_id,)).fetchone()
            is not None
        )

    def visibility_version(self) -> str:
        """Changes whenever a post is hidden or unhidden, so the web app knows to reload."""
        return self.db.execute("SELECT value FROM relay_state WHERE key = 'visibility'").fetchone()[
            0
        ]

    def set_hidden(self, post_id: str, hidden: bool) -> bool:
        """Return False for unknown IDs and events that aren't posts.

        Otherwise the visibility version changes, and the feed tells every process."""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if not self.db.execute(
                "SELECT 1 FROM events WHERE id = ? AND kind = 1", (post_id,)
            ).fetchone():
                return False
            if hidden:
                self.db.execute("INSERT OR IGNORE INTO hidden_posts VALUES (?)", (post_id,))
            else:
                self.db.execute("DELETE FROM hidden_posts WHERE id = ?", (post_id,))
            version = secrets.token_hex(16)
            self.db.execute("UPDATE relay_state SET value = ? WHERE key = 'visibility'", (version,))
            self._add_to_feed(visibility=version)
        return True

    def reported_posts(self) -> list[dict]:
        """Newest reports first. Count a reporter once even across different reasons."""
        posts = {}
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
            author = next((tag for tag in tags if tag[0] == "p"), None)
            if not target or not author:
                continue
            post_id = target[1]
            reason = next(
                (tag[2] for tag in (target, author) if len(tag) >= 3 and tag[2] in REPORT_TYPES),
                None,
            )
            if not reason:
                continue
            if post_id not in posts:
                post = self.db.execute(
                    "SELECT raw FROM events WHERE id = ? AND kind = 1", (post_id,)
                ).fetchone()
                if not post:
                    continue
                posts[post_id] = json.loads(post["raw"])
            if posts[post_id]["pubkey"] != author[1]:
                continue
            reporters.setdefault(post_id, set()).add(report["pubkey"])
            reasons.setdefault(post_id, set()).add(reason)

        return [
            {
                "post": posts[post_id],
                "hidden": self.is_hidden(post_id),
                "reporter_count": len(keys),
                "reasons": sorted(reasons[post_id]),
            }
            for post_id, keys in reporters.items()
        ]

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

    def _check_protected_handle(self, handle: str) -> None:
        rows = self.db.execute(
            "SELECT handle FROM reserved_handles UNION "
            "SELECT handle FROM members WHERE role IN ('club', 'bhawan', 'department')"
        )
        if any(lookalike(handle, row["handle"]) for row in rows):
            raise ValueError("that handle is reserved or looks too similar to a protected handle")

    def remove_member(self, handle: str) -> None:
        check_handle(handle)
        with self.db:
            cursor = self.db.execute("DELETE FROM members WHERE handle = ?", (handle,))
            if cursor.rowcount == 0:
                raise ValueError("no member has that handle")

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
