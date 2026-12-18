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

from .filters import matches
from .handles import lookalike
from .transparency import MerkleTree, canonical_entry

REPORT_KIND = 1984
MODERATION_REASONS = frozenset({"spam", "harassment", "privacy", "other", "restored"})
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
CREATE TABLE IF NOT EXISTS deleted_events (
    event_id TEXT PRIMARY KEY, deletion_event_id TEXT NOT NULL, author_pubkey TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_deletions (
    event_id TEXT NOT NULL, deletion_event_id TEXT NOT NULL, author_pubkey TEXT NOT NULL,
    PRIMARY KEY(event_id,deletion_event_id)
);
CREATE TABLE IF NOT EXISTS signing_key_transitions (
    old_key_id TEXT PRIMARY KEY, new_key_id TEXT NOT NULL, new_public_key TEXT NOT NULL,
    timestamp INTEGER NOT NULL, signature TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS legacy_events (event_id TEXT PRIMARY KEY);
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


def _moderation_commitment(entry: dict) -> str:
    hidden = entry.get("type") == "moderation-hide"
    if entry.get("reason") is None:
        # Compatibility for moderation leaves written before reason categories were added.
        material = (
            f"moderation:{entry.get('pubkey')}:{entry.get('event_id')}:{hidden}:"
            f"{entry.get('index')}"
        )
    else:
        material = (
            f"moderation:{entry.get('pubkey')}:{entry.get('event_id')}:{hidden}:"
            f"{entry.get('reason')}:{entry.get('index')}"
        )
    return hashlib.sha256(material.encode()).hexdigest()


class Store:
    def __init__(self, path: str):
        # Each process runs the relay in one thread, so one connection is enough. Other
        # processes may be writing too, so wait for them instead of failing.
        self.db = sqlite3.connect(path, timeout=BUSY_SECONDS, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        try:
            self._use_wal()
            self.db.executescript(SCHEMA)
            self._index_replacements()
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
            return self._add_event_in_transaction(event)

    def _add_event_in_transaction(self, event: dict) -> bool:
        pending = self.db.execute(
            "SELECT deletion_event_id,author_pubkey FROM pending_deletions WHERE event_id=?",
            (event["id"],),
        ).fetchall()
        if pending:
            for request in pending:
                if request["author_pubkey"] == event["pubkey"]:
                    self.db.execute(
                        "INSERT OR IGNORE INTO deleted_events "
                        "(event_id,deletion_event_id,author_pubkey) VALUES(?,?,?)",
                        (event["id"], request["deletion_event_id"], event["pubkey"]),
                    )
            self.db.execute("DELETE FROM pending_deletions WHERE event_id=?", (event["id"],))
        if self.was_deleted(event["id"]):
            return False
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
        if cursor.rowcount != 1:
            return False

        now = int(time.time())
        if event["kind"] != REPORT_KIND:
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

        if event["kind"] == 5:
            for tag in event.get("tags", []):
                if len(tag) < 2 or tag[0] != "e":
                    continue
                target = self.db.execute(
                    "SELECT pubkey FROM events WHERE id=?", (tag[1],)
                ).fetchone()
                if target is None:
                    self.db.execute(
                        "INSERT OR IGNORE INTO pending_deletions "
                        "(event_id,deletion_event_id,author_pubkey) VALUES(?,?,?)",
                        (tag[1], event["id"], event["pubkey"]),
                    )
                elif target["pubkey"] == event["pubkey"]:
                    self.db.execute(
                        "INSERT OR IGNORE INTO deleted_events "
                        "(event_id,deletion_event_id,author_pubkey) VALUES(?,?,?)",
                        (tag[1], event["id"], event["pubkey"]),
                    )
                    self.db.execute("DELETE FROM events WHERE id=?", (tag[1],))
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

    def was_deleted(self, event_id: str) -> bool:
        return (
            self.db.execute("SELECT 1 FROM deleted_events WHERE event_id=?", (event_id,)).fetchone()
            is not None
        )

    def transparency_tree(self) -> MerkleTree:
        return MerkleTree(
            row["entry_json"]
            for row in self.db.execute(
                "SELECT entry_json FROM transparency_entries ORDER BY entry_index"
            )
        )

    def transparency_proof(self, event_id: str) -> dict | None:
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
            "SELECT * FROM signed_tree_heads WHERE tree_size<=? "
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
        deletion = self.db.execute(
            "SELECT deletion_event_id,author_pubkey FROM deleted_events WHERE event_id=?",
            (event_id,),
        ).fetchone()
        if deletion:
            related["deleted_by"] = dict(deletion)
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
                        "checkpoint": {"version": 1, **dict(head)},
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
            "checkpoint": {"version": 1, **dict(head)},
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
                hidden = entry.get("type") == "moderation-hide"
                reason = entry.get("reason")
                expected = _moderation_commitment(entry)
                if (
                    entry.get("type") not in ("moderation-hide", "moderation-unhide")
                    or (
                        reason is not None
                        and (
                            reason not in MODERATION_REASONS
                            or (hidden and reason == "restored")
                            or (not hidden and reason != "restored")
                        )
                    )
                    or expected != entry.get("event_commitment")
                ):
                    problems.append(f"MODERATION_ENTRY_MODIFIED index={row['entry_index']}")
                continue
            seen.add(row["event_id"])
            event_row = self.db.execute(
                "SELECT raw FROM events WHERE id=?", (row["event_id"],)
            ).fetchone()
            if not event_row:
                if self.was_deleted(row["event_id"]):
                    problems.append(
                        f"AUTHORIZED_NIP09_DELETION {row['event_id']} "
                        "(database copy removed; historical commitment retained)"
                    )
                else:
                    entry = json.loads(row["entry_json"])
                    superseded = False
                    if entry.get("kind") in (31922, 31923):
                        for current in self.db.execute(
                            "SELECT raw FROM events WHERE pubkey=? AND kind=?",
                            (entry["pubkey"], entry["kind"]),
                        ):
                            candidate = json.loads(current["raw"])
                            d_tag = next(
                                (
                                    tag[1]
                                    for tag in candidate["tags"]
                                    if len(tag) > 1 and tag[0] == "d"
                                ),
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
        from .transparency import verify_key_transition, verify_tree_head

        previous = None
        for head in self.db.execute("SELECT * FROM signed_tree_heads ORDER BY tree_size,timestamp"):
            data = dict(head)
            if not data.get("public_key") or not verify_tree_head(data):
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
        keys = {
            row["key_id"]: row["public_key"]
            for row in self.db.execute("SELECT key_id,public_key FROM signed_tree_heads")
        }
        for transition in self.db.execute("SELECT * FROM signing_key_transitions"):
            item = dict(transition)
            if (
                item["old_key_id"] not in keys
                or item["new_key_id"] not in keys
                or not verify_key_transition(item, keys[item["old_key_id"]])
            ):
                problems.append(
                    f"INVALID_KEY_TRANSITION {item['old_key_id']}->{item['new_key_id']}"
                )
        return problems

    def save_tree_head(
        self, signing_key_hex: str, previous_signing_key_hex: str | None = None
    ) -> dict:
        from .transparency import sign_key_transition, sign_tree_head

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
                and previous["key_id"] == head["key_id"]
            ):
                return previous
            if previous and previous["key_id"] != head["key_id"]:
                if not previous_signing_key_hex:
                    raise ValueError(
                        "key rotation requires CHAUPAL_TRANSPARENCY_PREVIOUS_SIGNING_KEY"
                    )
                transition = sign_key_transition(
                    previous_signing_key_hex, head["public_key"], head["timestamp"]
                )
                if transition["old_key_id"] != previous["key_id"]:
                    raise ValueError("previous key does not match the latest signed tree head")
                self.db.execute(
                    "INSERT INTO signing_key_transitions "
                    "(old_key_id,new_key_id,new_public_key,timestamp,signature) VALUES(?,?,?,?,?)",
                    (
                        transition["old_key_id"],
                        transition["new_key_id"],
                        transition["new_public_key"],
                        transition["timestamp"],
                        transition["signature"],
                    ),
                )
            self.db.execute(
                "INSERT OR IGNORE INTO signed_tree_heads "
                "(tree_size,root_hash,timestamp,key_id,signature,public_key) VALUES(?,?,?,?,?,?)",
                (
                    head["tree_size"],
                    head["root_hash"],
                    head["timestamp"],
                    head["key_id"],
                    head["signature"],
                    head["public_key"],
                ),
            )
        return head

    def latest_tree_head(self) -> dict | None:
        row = self.db.execute(
            "SELECT * FROM signed_tree_heads "
            "ORDER BY tree_size DESC,timestamp DESC,rowid DESC LIMIT 1"
        ).fetchone()
        return {"version": 1, **dict(row)} if row else None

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
        where = [
            "kind != ?",
            "id NOT IN (SELECT id FROM hidden_posts)",
            "id NOT IN (SELECT event_id FROM deleted_events)",
        ]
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

    def set_hidden(
        self, post_id: str, hidden: bool, actor: str = "unknown", reason: str | None = None
    ) -> bool:
        """Return False for unknown IDs and events that aren't posts.

        Otherwise the visibility version changes, and the feed tells every process."""
        reason = reason or ("other" if hidden else "restored")
        if reason not in MODERATION_REASONS or (hidden and reason == "restored"):
            raise ValueError("invalid moderation reason")
        if not hidden and reason != "restored":
            raise ValueError("unhide reason must be restored")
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
            index = self.db.execute(
                "SELECT COALESCE(MAX(entry_index)+1,0) FROM transparency_entries"
            ).fetchone()[0]
            timestamp = int(time.time())
            entry_type = "moderation-hide" if hidden else "moderation-unhide"
            commitment = hashlib.sha256(
                f"moderation:{actor}:{post_id}:{hidden}:{reason}:{index}".encode()
            ).hexdigest()
            control = {
                "schema": "chaupal-transparency-entry",
                "version": 1,
                "index": index,
                "type": entry_type,
                "event_id": post_id,
                "kind": 1,
                "pubkey": actor,
                "reason": reason,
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
