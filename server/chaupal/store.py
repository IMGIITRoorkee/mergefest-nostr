"""Everything the relay saves, in one SQLite file: events and members.

Several relay processes can share the file. The `feed` table is how they hear about each
other's new events: every event that should go out to subscribers gets a row there, in the
same transaction that saves it, and each process reads the rows it hasn't seen yet (see
relay.py). Hiding or unhiding a post adds a row too, so every process can tell its feeds.
"""

import hashlib
import json
import re
import secrets
import sqlite3
import time
from collections.abc import Callable, Iterable
from contextlib import closing, nullcontext

from .events import HEX_64, MAX_INT, MIN_INT, is_int, is_text, parse_expiration
from .filters import is_tag_letter
from .handles import lookalike
from .polls import POLL, VOTE, Poll
from .transparency import MerkleTree, canonical_entry

ID_MODERATED_KINDS = (1, POLL)
REPORT_KIND = 1984
REPORT_TYPES = {"nudity", "malware", "profanity", "illegal", "spam", "impersonation", "other"}
# Profiles (0) and calendar events (31922, 31923) can be replaced by a newer version, so a hide
# covers the author's slot for them, not one event id.
SLOT_KINDS = (0, 31922, 31923)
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
CREATE TABLE IF NOT EXISTS transparency_entries (
    entry_index INTEGER PRIMARY KEY, event_id TEXT NOT NULL, entry_json TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL, event_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS transparency_event ON transparency_entries(event_id);
CREATE TABLE IF NOT EXISTS transparency_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS signed_tree_heads (
    tree_size INTEGER NOT NULL, root_hash TEXT NOT NULL, timestamp INTEGER NOT NULL,
    key_id TEXT NOT NULL, signature TEXT NOT NULL, public_key TEXT NOT NULL,
    PRIMARY KEY(tree_size, root_hash, key_id, timestamp)
);
CREATE TABLE IF NOT EXISTS legacy_events (event_id TEXT PRIMARY KEY);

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


def _moderation_commitment(entry: dict) -> str:
    hidden = entry.get("type") == "moderation-hide"
    return hashlib.sha256(
        f"moderation:{entry.get('pubkey')}:{entry.get('event_id')}:{hidden}:{entry.get('index')}".encode()
    ).hexdigest()


def _expires_at(event: dict) -> int | None:
    # Keep NIP-40's first-tag and malformed-tag rules. Valid timestamps
    # can be wider than the integers accepted by the SQLite driver.
    expiration, _ = parse_expiration(event)
    return None if expiration is None else max(MIN_INT, min(expiration, MAX_INT))


class Store:
    def __init__(self, path: str, now: Callable[[], float] | None = None):
        self.path = path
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
            head_columns = {
                row["name"] for row in self.db.execute("PRAGMA table_info(signed_tree_heads)")
            }
            if "public_key" not in head_columns:
                self.db.execute(
                    "ALTER TABLE signed_tree_heads ADD COLUMN public_key TEXT NOT NULL DEFAULT ''"
                )
            self._upgrade_tree_head_keys()
            with self.db:
                self.db.execute(
                    "INSERT OR IGNORE INTO relay_state VALUES ('visibility', ?)",
                    (secrets.token_hex(16),),
                )
                activated = self.db.execute(
                    "INSERT OR IGNORE INTO transparency_state(key,value) VALUES('activated_at',?)",
                    (str(int(time.time())),),
                )
                if activated.rowcount:
                    self.db.execute(
                        "INSERT OR IGNORE INTO legacy_events(event_id) SELECT id FROM events"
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

    def _upgrade_tree_head_keys(self) -> None:
        primary_key_columns = {
            row["name"]
            for row in self.db.execute("PRAGMA table_info(signed_tree_heads)")
            if row["pk"]
        }
        expected = {"tree_size", "root_hash", "key_id", "timestamp"}
        if expected <= primary_key_columns:
            return
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self.db.execute("ALTER TABLE signed_tree_heads RENAME TO signed_tree_heads_old")
            self.db.execute(
                "CREATE TABLE signed_tree_heads ("
                "tree_size INTEGER NOT NULL, root_hash TEXT NOT NULL, "
                "timestamp INTEGER NOT NULL, key_id TEXT NOT NULL, signature TEXT NOT NULL, "
                "public_key TEXT NOT NULL, PRIMARY KEY(tree_size,root_hash,key_id,timestamp))"
            )
            self.db.execute(
                "INSERT INTO signed_tree_heads "
                "SELECT tree_size,root_hash,timestamp,key_id,signature,public_key "
                "FROM signed_tree_heads_old"
            )
            self.db.execute("DROP TABLE signed_tree_heads_old")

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
            return self._add_event_in_transaction(event)

    def _add_event_in_transaction(self, event: dict) -> bool:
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
        if cursor.rowcount != 1:
            return False

        if key is not None:
            # ON UPDATE moved the previous version's tags to the new ID.
            self.db.execute("DELETE FROM event_tags WHERE event_id = ?", (event["id"],))

        now = int(time.time())
        if event["kind"] != REPORT_KIND:
            self._insert_tags(event)
            self._add_to_feed(event=event)
        member = self.member(event["pubkey"])
        logged_kinds = (1, 5, 31922, 31923)
        if event["kind"] in logged_kinds and (
            event["kind"] != 1 or member and member["role"] in ("club", "bhawan", "department")
        ):
            next_index = self.db.execute(
                "SELECT COALESCE(MAX(entry_index)+1,0) FROM transparency_entries"
            ).fetchone()[0]
            entry = canonical_entry(next_index, event, now)
            encoded = json.dumps(entry, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
            self.db.execute(
                "INSERT INTO transparency_entries "
                "(entry_index,event_id,entry_json,first_seen_at,event_hash) VALUES(?,?,?,?,?)",
                (next_index, event["id"], encoded, now, entry["event_commitment"]),
            )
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

    def transparency_tree(self) -> MerkleTree:
        return MerkleTree(
            row["entry_json"]
            for row in self.db.execute(
                "SELECT entry_json FROM transparency_entries ORDER BY entry_index"
            )
        )

    def transparency_proof(self, event_id: str) -> dict | None:
        from .transparency import stored_tree_head

        rows = self.db.execute(
            "SELECT entry_index,entry_json FROM transparency_entries ORDER BY entry_index"
        ).fetchall()
        matches = [
            i
            for i, row in enumerate(rows)
            if json.loads(row["entry_json"]).get("event_id") == event_id
        ]
        if not matches:
            return None
        moderation_indices = [
            i
            for i in matches
            if json.loads(rows[i]["entry_json"]).get("type", "").startswith("moderation-")
        ]
        regular_indices = [
            i
            for i in matches
            if not json.loads(rows[i]["entry_json"]).get("type", "").startswith("moderation-")
        ]
        index = (regular_indices or matches)[0]
        head = self.db.execute(
            "SELECT * FROM signed_tree_heads WHERE key_id=public_key AND tree_size<=? "
            "ORDER BY tree_size DESC,timestamp DESC LIMIT 1",
            (len(rows),),
        ).fetchone()
        entry = json.loads(rows[index]["entry_json"])
        related = {
            "moderations": [
                {"status": "pending", "entry": json.loads(rows[i]["entry_json"])}
                for i in moderation_indices
            ]
        }
        if not head or index >= head["tree_size"]:
            return {
                "status": "pending",
                "entry": entry,
                "first_seen_at": entry["first_seen_at"],
                **related,
            }
        tree = MerkleTree(row["entry_json"] for row in rows[: head["tree_size"]])
        related["moderations"] = []
        for moderation_index in moderation_indices:
            moderation_entry = json.loads(rows[moderation_index]["entry_json"])
            if moderation_index < head["tree_size"]:
                related["moderations"].append(
                    {
                        "status": "included",
                        "entry": moderation_entry,
                        "index": moderation_index,
                        "tree_size": tree.size,
                        "root": tree.root,
                        "proof": tree.inclusion_proof(moderation_index),
                        "checkpoint": stored_tree_head(dict(head)),
                    }
                )
            else:
                related["moderations"].append({"status": "pending", "entry": moderation_entry})
        event_row = self.db.execute("SELECT raw FROM events WHERE id=?", (event_id,)).fetchone()
        if entry.get("type", "").startswith("moderation-"):
            digest = _moderation_commitment(entry)
            if digest != entry["event_commitment"]:
                return {"status": "invalid", "first_seen_at": entry["first_seen_at"], **related}
        elif event_row:
            digest = hashlib.sha256(
                json.dumps(
                    json.loads(event_row["raw"]),
                    sort_keys=True,
                    separators=(",", ":"),
                    ensure_ascii=False,
                ).encode()
            ).hexdigest()
            if digest != entry["event_commitment"]:
                return {"status": "invalid", "first_seen_at": entry["first_seen_at"], **related}
        if head["root_hash"] != tree.root:
            return {"status": "inconsistent", **related}
        return {
            "status": "included",
            "entry": entry,
            "index": index,
            "tree_size": tree.size,
            "root": tree.root,
            "proof": tree.inclusion_proof(index),
            "checkpoint": stored_tree_head(dict(head)),
            **related,
        }

    def transparency_audit(self) -> list[str]:
        problems = []
        seen = set()
        rows = self.db.execute(
            "SELECT entry_index,event_id,event_hash,entry_json "
            "FROM transparency_entries ORDER BY entry_index"
        ).fetchall()
        for row in rows:
            try:
                entry = json.loads(row["entry_json"])
            except (TypeError, ValueError):
                problems.append(f"LOG_ENTRY_MODIFIED index={row['entry_index']}")
                continue
            moderation = entry.get("type", "").startswith("moderation-")
            if (
                entry.get("index") != row["entry_index"]
                or entry.get("event_commitment") != row["event_hash"]
                or (moderation and row["event_id"] != f"moderation:{row['entry_index']}")
                or (not moderation and entry.get("event_id") != row["event_id"])
            ):
                problems.append(f"LOG_ENTRY_MODIFIED index={row['entry_index']}")
            if moderation:
                expected = _moderation_commitment(entry)
                if entry.get("type") not in (
                    "moderation-hide",
                    "moderation-unhide",
                ) or expected != entry.get("event_commitment"):
                    problems.append(f"MODERATION_ENTRY_MODIFIED index={row['entry_index']}")
                continue
            seen.add(row["event_id"])
            event_row = self.db.execute(
                "SELECT raw FROM events WHERE id=?", (row["event_id"],)
            ).fetchone()
            if not event_row:
                entry = json.loads(row["entry_json"])
                superseded = False
                if entry.get("kind") in (31922, 31923):
                    for current in self.db.execute(
                        "SELECT raw FROM events WHERE pubkey=? AND kind=?",
                        (entry["pubkey"], entry["kind"]),
                    ):
                        candidate = json.loads(current["raw"])
                        d_tag = next(
                            (tag[1] for tag in candidate["tags"] if len(tag) > 1 and tag[0] == "d"),
                            "",
                        )
                        if entry.get("d_tag", "") == d_tag:
                            superseded = True
                label = "SUPERSEDED_CALENDAR_VERSION" if superseded else "MISSING_FROM_DATABASE"
                problems.append(f"{label} {row['event_id']} (historical commitment retained)")
            else:
                digest = hashlib.sha256(
                    json.dumps(
                        json.loads(event_row["raw"]),
                        sort_keys=True,
                        separators=(",", ":"),
                        ensure_ascii=False,
                    ).encode()
                ).hexdigest()
                if digest != row["event_hash"]:
                    problems.append(f"EVENT_MODIFIED {row['event_id']}")
        for row in self.db.execute(
            "SELECT id,pubkey,kind FROM events WHERE kind IN (1,5,31922,31923)"
        ):
            if self.db.execute(
                "SELECT 1 FROM legacy_events WHERE event_id=?", (row["id"],)
            ).fetchone():
                continue
            member = self.member(row["pubkey"])
            if (
                row["kind"] != 1 or member and member["role"] in ("club", "bhawan", "department")
            ) and row["id"] not in seen:
                problems.append(f"MISSING_LOG_ENTRY {row['id']}")
        indices = [
            row[0]
            for row in self.db.execute(
                "SELECT entry_index FROM transparency_entries ORDER BY entry_index"
            )
        ]
        if indices != list(range(len(indices))):
            problems.append("LOG_REORDERED_OR_MISSING_ENTRY")
        from .transparency import stored_tree_head, verify_tree_head

        previous = None
        for head in self.db.execute(
            "SELECT * FROM signed_tree_heads WHERE key_id=public_key ORDER BY tree_size,timestamp"
        ):
            data = stored_tree_head(dict(head))
            if not verify_tree_head(data):
                problems.append(f"INVALID_CHECKPOINT size={head['tree_size']}")
            prefix = MerkleTree(
                row["entry_json"]
                for row in self.db.execute(
                    "SELECT entry_json FROM transparency_entries ORDER BY entry_index LIMIT ?",
                    (head["tree_size"],),
                )
            )
            if prefix.size != head["tree_size"] or prefix.root != head["root_hash"]:
                problems.append(f"CHECKPOINT_ROOT_MISMATCH size={head['tree_size']}")
            if previous and head["tree_size"] >= previous["tree_size"]:
                proof = prefix.consistency_proof(previous["tree_size"])
                if not MerkleTree.verify_consistency(
                    previous["tree_size"],
                    head["tree_size"],
                    previous["root_hash"],
                    prefix.root,
                    proof,
                ):
                    problems.append(
                        f"INCONSISTENT_CHECKPOINTS {previous['tree_size']}->{head['tree_size']}"
                    )
            previous = data
        return problems

    def save_tree_head(self, signing_key_hex: str) -> dict:
        from .transparency import sign_tree_head

        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            tree = self.transparency_tree()
            previous = self.latest_tree_head()
            timestamp = max(int(time.time()), previous["timestamp"] if previous else 0)
            head = sign_tree_head(tree.size, tree.root, timestamp, signing_key_hex)
            if (
                previous
                and previous["tree_size"] == head["tree_size"]
                and previous["root_hash"] == head["root_hash"]
            ):
                return previous
            self.db.execute(
                "INSERT OR IGNORE INTO signed_tree_heads "
                "(tree_size,root_hash,timestamp,key_id,signature,public_key) VALUES(?,?,?,?,?,?)",
                (
                    head["tree_size"],
                    head["root_hash"],
                    head["timestamp"],
                    head["event"]["pubkey"],
                    head["event"]["sig"],
                    head["event"]["pubkey"],
                ),
            )
        if not self.add_event(head["event"]):
            raise RuntimeError("could not publish signed tree-head event")
        return head

    def latest_tree_head(self) -> dict | None:
        from .transparency import stored_tree_head

        row = self.db.execute(
            "SELECT * FROM signed_tree_heads "
            "WHERE key_id=public_key "
            "ORDER BY tree_size DESC,timestamp DESC,rowid DESC LIMIT 1"
        ).fetchone()
        return stored_tree_head(dict(row)) if row else None

    def tree_head_with_consistency_proof(self, old_size: int) -> dict | None:
        head = self.latest_tree_head()
        if not head:
            return None
        if old_size < 0:
            raise ValueError("old tree size must not be negative")
        if old_size > head["tree_size"]:
            proof = []
        else:
            prefix = MerkleTree(
                row["entry_json"]
                for row in self.db.execute(
                    "SELECT entry_json FROM transparency_entries ORDER BY entry_index LIMIT ?",
                    (head["tree_size"],),
                )
            )
            proof = prefix.consistency_proof(old_size)
        return {"head": head, "consistency_proof": proof}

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
        where = [
            "kind != ?",
            "id NOT IN (SELECT id FROM hidden_posts)",
            # Hidden profiles and calendar events, by slot. Every query path uses this clause,
            # including the one that starts from the tag index.
            f"NOT {_HIDDEN_SLOT}",
        ]
        # Expired events must not consume a slot in any branch of the query.
        where.append("(expires_at IS NULL OR expires_at > ?)")
        params = [REPORT_KIND, self.now()]
        for field, column in (("ids", "id"), ("authors", "pubkey"), ("kinds", "kind")):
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
            fields = "tagged_at, event_id" if ids_only else "tagged_at, event_id, raw"
            select = (
                f"SELECT {fields} FROM event_tags JOIN events ON id = event_id "
                f"WHERE letter = ? AND value = ? AND {predicate}"
            )
            sql = " UNION ".join(select for _ in values)
            sql += " ORDER BY tagged_at DESC, event_id LIMIT ?"
            params = [arg for value in values for arg in (letter, value, *params)]
        else:
            fields = "created_at, id" if ids_only else "raw"
            # Negentropy sorts the full set itself. Only a limited filter needs the newest first.
            order = "" if ids_only and "limit" not in filter_ else " ORDER BY created_at DESC, id"
            sql = f"SELECT {fields} FROM events WHERE {predicate}{order} LIMIT ?"
        return db.execute(sql, [*params, limit])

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

    # --------------------------------------------------------------- moderation

    def is_hidden(self, post_id: str) -> bool:
        return (
            self.db.execute("SELECT 1 FROM hidden_posts WHERE id = ?", (post_id,)).fetchone()
            is not None
        )

    def is_event_hidden(self, event: dict) -> bool:
        """Whether a moderator hid this post, or the profile or calendar slot it belongs to."""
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

    def set_hidden(self, post_id: str, hidden: bool, actor: str = "unknown") -> bool:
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
            if row["kind"] in ID_MODERATED_KINDS:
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
            self._log_moderation(post_id, row["kind"], hidden, actor)
            self._visibility_changed()
        return True

    def set_hidden_address(self, address: str, hidden: bool, actor: str = "unknown") -> bool:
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
            self._log_moderation(address, kind, hidden, actor)
            self._visibility_changed()
        return True

    def _log_moderation(self, target_id: str, kind: int, hidden: bool, actor: str) -> None:
        index = self.db.execute(
            "SELECT COALESCE(MAX(entry_index)+1,0) FROM transparency_entries"
        ).fetchone()[0]
        timestamp = int(time.time())
        entry_type = "moderation-hide" if hidden else "moderation-unhide"
        commitment = hashlib.sha256(
            f"moderation:{actor}:{target_id}:{hidden}:{index}".encode()
        ).hexdigest()
        control = {
            "schema": "chaupal-transparency-entry",
            "version": 1,
            "index": index,
            "type": entry_type,
            "event_id": target_id,
            "kind": kind,
            "pubkey": actor,
            "created_at": timestamp,
            "first_seen_at": timestamp,
            "event_commitment": commitment,
        }
        encoded = json.dumps(control, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        self.db.execute(
            "INSERT INTO transparency_entries "
            "(entry_index,event_id,entry_json,first_seen_at,event_hash) VALUES(?,?,?,?,?)",
            (index, f"moderation:{index}", encoded, timestamp, commitment),
        )

    def _visibility_changed(self) -> None:
        version = secrets.token_hex(16)
        self.db.execute("UPDATE relay_state SET value = ? WHERE key = 'visibility'", (version,))
        self._add_to_feed(visibility=version)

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
