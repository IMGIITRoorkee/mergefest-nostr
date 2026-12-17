"""Everything the relay saves, in one SQLite file: events and members."""

import json
import re
import sqlite3
import time

from .filters import is_tag_letter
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
"""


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
        # The relay runs in one thread, so one connection is enough.
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        try:
            self.db.execute("PRAGMA foreign_keys = ON")
            self.db.executescript(SCHEMA)
            self._index_replacements()
            self._index_tags()
        except Exception:
            self.db.close()
            raise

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
            for row in self.db.execute("SELECT raw FROM events"):
                self._insert_tags(json.loads(row["raw"]))
            self.db.execute(
                "CREATE INDEX tags_lookup ON event_tags (letter, value, tagged_at DESC, event_id)"
            )
            self.db.execute("PRAGMA user_version = 2")

    def _insert_tags(self, event: dict) -> None:
        self.db.executemany(
            "INSERT OR IGNORE INTO event_tags VALUES (?, ?, ?, ?)",
            (
                (event["id"], tag[0], tag[1], event["created_at"])
                for tag in event["tags"]
                if len(tag) >= 2 and is_tag_letter(tag[0])
            ),
        )

    def close(self) -> None:
        self.db.close()

    # ------------------------------------------------------------------ events

    def add_event(self, event: dict) -> bool:
        """Return whether this is a new event accepted by the store."""
        if 20000 <= event["kind"] < 30000:
            return True
        key = _replacement_key(event)
        with self.db:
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
                    "key": key,
                },
            )
            if not cursor.rowcount:
                return False
            if key is not None:
                # ON UPDATE moved the previous version's tags to the new ID.
                self.db.execute("DELETE FROM event_tags WHERE event_id = ?", (event["id"],))
            self._insert_tags(event)
        return True

    def has_event(self, event_id: str) -> bool:
        row = self.db.execute("SELECT 1 FROM events WHERE id = ?", (event_id,)).fetchone()
        return row is not None

    def query(self, filters: list[dict], max_limit: int) -> list[dict]:
        """Events matching any of the filters, newest first."""
        found: dict[str, dict] = {}
        for filter_ in filters:
            for event in self._query_one(filter_, max_limit):
                found[event["id"]] = event
        return sorted(found.values(), key=lambda e: e["created_at"], reverse=True)

    def _query_one(self, filter_: dict, max_limit: int) -> list[dict]:
        source = "events"
        order = "created_at DESC"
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

        for key, values in filter_.items():
            if not key.startswith("#"):
                continue
            if not values:
                return []
            if source == "events" and len(values) == 1:
                # A single pair occurs at most once per event. Read the index
                # newest first so even a popular tag can stop at LIMIT.
                source = "event_tags JOIN events ON id = event_id"
                order = "tagged_at DESC, event_id"
                where.append("letter = ? AND value = ?")
            else:
                # Membership avoids duplicate events when several values match.
                slots = ", ".join("?" for _ in values)
                where.append(
                    "id IN (SELECT event_id FROM event_tags "
                    f"WHERE letter = ? AND value IN ({slots}))"
                )
            params.extend([key[1:], *values])

        sql = f"SELECT raw FROM {source} WHERE " + " AND ".join(where)
        sql += f" ORDER BY {order} LIMIT ?"
        params.append(min(filter_.get("limit", max_limit), max_limit))
        return [json.loads(row["raw"]) for row in self.db.execute(sql, params)]

    # --------------------------------------------------------------- moderation

    def is_hidden(self, post_id: str) -> bool:
        return (
            self.db.execute("SELECT 1 FROM hidden_posts WHERE id = ?", (post_id,)).fetchone()
            is not None
        )

    def set_hidden(self, post_id: str, hidden: bool) -> bool:
        """Return False for unknown IDs and events that aren't posts."""
        with self.db:
            if not self.db.execute(
                "SELECT 1 FROM events WHERE id = ? AND kind = 1", (post_id,)
            ).fetchone():
                return False
            if hidden:
                self.db.execute("INSERT OR IGNORE INTO hidden_posts VALUES (?)", (post_id,))
            else:
                self.db.execute("DELETE FROM hidden_posts WHERE id = ?", (post_id,))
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
