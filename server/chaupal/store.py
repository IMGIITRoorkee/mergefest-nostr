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
from collections.abc import Callable

from .events import MAX_INT, MIN_INT, parse_expiration
from .filters import is_tag_letter, required_search_hits, search_query_tokens, search_tokens
from .handles import lookalike

REPORT_KIND = 1984
REPORT_TYPES = {"nudity", "malware", "profanity", "illegal", "spam", "impersonation", "other"}
# Profiles (0) and calendar events (31922, 31923) can be replaced by a newer version, so a hide
# covers the author's slot for them, not one event id.
SLOT_KINDS = (0, 31922, 31923)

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

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
    id UNINDEXED,
    content,
    tokenize="porter unicode61 categories 'L* N* M*'"
);
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts_vocab USING fts5vocab(events_fts, instance);

CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
    INSERT INTO events_fts (id, content)
    VALUES (new.id, COALESCE(json_extract(new.raw, '$.content'), ''));
END;

CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
    DELETE FROM events_fts WHERE id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events BEGIN
    DELETE FROM events_fts WHERE id = old.id;
    INSERT INTO events_fts (id, content)
    VALUES (new.id, COALESCE(json_extract(new.raw, '$.content'), ''));
END;

CREATE TABLE IF NOT EXISTS hidden_posts (id TEXT PRIMARY KEY);

-- Hidden profiles and calendar events, by the author's slot, so a new version stays hidden.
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

-- Small values every process shares: the visibility version, and the last feed row deleted.
CREATE TABLE IF NOT EXISTS relay_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- Banned keys: they can't join or post. Their old posts stay until someone hides them.
CREATE TABLE IF NOT EXISTS banned_keys (
    pubkey TEXT PRIMARY KEY,
    handle TEXT NOT NULL,
    -- The role the key had, so unbanning can say what to restore. Blank if it wasn't a member.
    role TEXT NOT NULL DEFAULT '',
    banned_at INTEGER NOT NULL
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
    """Split a NIP-01 address "kind:pubkey:d" for a profile or calendar event.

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


class Store:
    def __init__(self, path: str, now: Callable[[], float] | None = None):
        self.now = now or time.time
        # Each process runs the relay in one thread, so one connection is enough. Other
        # processes may be writing too, so wait for them instead of failing.
        self.db = sqlite3.connect(path, timeout=BUSY_SECONDS, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        try:
            self._use_wal()
            self.db.execute("PRAGMA foreign_keys = ON")
            self.db.executescript(SCHEMA)
            self._index_replacements()
            self._index_tags()
            self._backfill_expirations()
            self._backfill_fts()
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

    def _backfill_fts(self) -> None:
        with self.db:
            self.db.execute(
                "INSERT INTO events_fts (id, content) "
                "SELECT id, COALESCE(json_extract(raw, '$.content'), '') FROM events "
                "WHERE id NOT IN (SELECT id FROM events_fts)"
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

    def has_event(self, event_id: str) -> bool:
        row = self.db.execute("SELECT 1 FROM events WHERE id = ?", (event_id,)).fetchone()
        return row is not None

    def query(self, filters: list[dict], max_limit: int) -> list[dict]:
        """Events matching any of the filters, best search match or newest first."""
        has_search = any("search" in filter_ for filter_ in filters)
        found: dict[str, tuple[float, dict]] = {}
        for filter_ in filters:
            for rank, event in self._query_one(filter_, max_limit):
                previous = found.get(event["id"])
                if previous is None or rank < previous[0]:
                    found[event["id"]] = (rank, event)
        if has_search:
            return [
                event
                for _, event in sorted(
                    found.values(),
                    key=lambda item: (item[0], -item[1]["created_at"], item[1]["id"]),
                )
            ]
        return sorted(
            (event for _, event in found.values()),
            key=lambda event: (-event["created_at"], event["id"]),
        )

    def _query_one(self, filter_: dict, max_limit: int) -> list[tuple[float, dict]]:
        where = [
            "events.kind != ?",
            "events.id NOT IN (SELECT id FROM hidden_posts)",
            # Hidden profiles and calendar events, by slot. Every query path uses this clause,
            # including the one that starts from the tag index.
            "NOT EXISTS (SELECT 1 FROM hidden_slots h WHERE h.pubkey = events.pubkey"
            " AND h.kind = events.kind AND h.key = events.replacement_key)",
        ]
        # Expired events must not consume a slot in any branch of the query.
        where.append("(expires_at IS NULL OR expires_at > ?)")
        params = [REPORT_KIND, self.now()]
        for field, column in (
            ("ids", "events.id"),
            ("authors", "events.pubkey"),
            ("kinds", "events.kind"),
        ):
            if field in filter_:
                if not filter_[field]:
                    return []
                where.append(f"{column} IN ({', '.join('?' for _ in filter_[field])})")
                params.extend(filter_[field])
        tags = [(k[1:], v) for k, v in filter_.items() if k.startswith("#")]
        tags.sort(key=lambda pair: len(pair[1]))
        limit = min(filter_.get("limit", max_limit), max_limit)
        if not limit or any(not values for _, values in tags):
            return []
        tokens = search_tokens(filter_["search"]) if "search" in filter_ else []
        if "search" in filter_ and not tokens:
            return []

        # For an author or ID lookup, probe the tag primary key for each candidate.
        # Otherwise merge the shortest list of ordered tag ranges, deduplicating
        # before LIMIT. Search results use FTS rank, so keep their tags as indexed
        # membership predicates instead of using the tag timestamp lead.
        by_event = "authors" in filter_ or "ids" in filter_
        lead = (
            tags.pop(0)
            if tags and not by_event and len(tags[0][1]) <= 16 and not tokens
            else None
        )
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
                    "events.id IN (SELECT event_id FROM event_tags "
                    f"WHERE letter = ? AND value IN ({slots}))"
                )
            params.extend([letter, *values])

        has_search = "search" in filter_
        if has_search:
            raw_tokens = search_query_tokens(filter_["search"])
            fts_query = " OR ".join(f'"{token}"' for token in raw_tokens)
            placeholders = ", ".join("?" for _ in tokens)
            where.append("events_fts MATCH ?")
            params.append(fts_query)
            where.append(
                "events.id IN ("
                "SELECT events.id FROM events_fts_vocab "
                "JOIN events_fts ON events_fts.rowid = events_fts_vocab.doc "
                "JOIN events ON events.id = events_fts.id "
                "WHERE events_fts MATCH ? AND events_fts_vocab.col = 'content' "
                f"AND events_fts_vocab.term IN ({placeholders}) "
                "GROUP BY events_fts_vocab.doc "
                "HAVING COUNT(DISTINCT events_fts_vocab.term) >= ?)"
            )
            params.extend([fts_query, *tokens, required_search_hits(len(tokens))])

        predicate = " AND ".join(where)
        if has_search:
            sql = (
                "SELECT events.raw, bm25(events_fts) AS rank FROM events "
                "JOIN events_fts ON events.id = events_fts.id "
                f"WHERE {predicate} "
                "ORDER BY rank ASC, events.created_at DESC, events.id ASC LIMIT ?"
            )
            rows = self.db.execute(sql, [*params, limit])
            return [(float(row["rank"]), json.loads(row["raw"])) for row in rows]
        if lead:
            letter, values = lead
            select = (
                "SELECT tagged_at, event_id, raw FROM event_tags JOIN events ON id = event_id "
                f"WHERE letter = ? AND value = ? AND {predicate}"
            )
            sql = " UNION ".join(select for _ in values)
            sql += " ORDER BY tagged_at DESC, event_id LIMIT ?"
            params = [arg for value in values for arg in (letter, value, *params)]
        else:
            sql = f"SELECT raw FROM events WHERE {predicate} ORDER BY created_at DESC, id LIMIT ?"
        return [
            (0.0, json.loads(row["raw"]))
            for row in self.db.execute(sql, [*params, limit])
        ]

    # --------------------------------------------------------------- moderation

    def is_hidden(self, post_id: str) -> bool:
        return (
            self.db.execute("SELECT 1 FROM hidden_posts WHERE id = ?", (post_id,)).fetchone()
            is not None
        )

    def is_event_hidden(self, event: dict) -> bool:
        """Whether a moderator hid this post, or the profile or calendar slot it belongs to."""
        if event["kind"] == 1:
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

    def set_hidden(self, post_id: str, hidden: bool) -> bool:
        """Hide or restore a post, or the profile or calendar slot an event belongs to.

        Return False for unknown IDs and kinds that can't be hidden. Otherwise the visibility
        version changes, and the feed tells every process."""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT pubkey, kind, replacement_key FROM events WHERE id = ?", (post_id,)
            ).fetchone()
            if row is None:
                return False
            if row["kind"] == 1:
                if hidden:
                    self.db.execute("INSERT OR IGNORE INTO hidden_posts VALUES (?)", (post_id,))
                else:
                    self.db.execute("DELETE FROM hidden_posts WHERE id = ?", (post_id,))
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
            version = secrets.token_hex(16)
            self.db.execute("UPDATE relay_state SET value = ? WHERE key = 'visibility'", (version,))
            self._add_to_feed(visibility=version)
        return True

    def set_hidden_address(self, address: str, hidden: bool) -> bool:
        """Hide or restore a profile or calendar slot by its address (kind:pubkey:d).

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
            version = secrets.token_hex(16)
            self.db.execute("UPDATE relay_state SET value = ? WHERE key = 'visibility'", (version,))
            self._add_to_feed(visibility=version)
        return True

    def reported_posts(self) -> list[dict]:
        """Newest reports first. Count a reporter once even across different reasons.

        A report on a post names its id. A report on a profile or calendar event also names
        its slot with an "a" tag (kind:pubkey:d), so it still counts after the author edits it,
        and the admin sees the latest version.
        """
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

        return [
            {
                "post": targets[key],
                "hidden": self.is_event_hidden(targets[key]),
                "reporter_count": len(keys),
                "reasons": sorted(reasons[key]),
                # Profiles and calendar events are hidden by this address, so a hide still
                # works after the author publishes a new version.
                **({"address": f"{key[2]}:{key[1]}:{key[3]}"} if key[0] == "slot" else {}),
            }
            for key, keys in reporters.items()
        ]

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
            kinds = (1, *SLOT_KINDS)
            placeholders = ", ".join("?" for _ in kinds)
            row = self.db.execute(
                f"SELECT raw FROM events WHERE id = ? AND kind IN ({placeholders})",
                (target[1], *kinds),
            ).fetchone()
            if row:
                event = json.loads(row["raw"])
                if event["kind"] == 1:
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
