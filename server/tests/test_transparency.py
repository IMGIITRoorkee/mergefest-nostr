import hashlib
import json
import secrets
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from chaupal.events import sign_event
from chaupal.store import Store
from chaupal.transparency import MerkleTree, leaf_hash, node_hash, sign_tree_head, verify_tree_head


def test_domain_separated_hashes():
    assert leaf_hash(b"x") == hashlib.sha256(b"\x00x").digest()
    assert (
        node_hash(b"a" * 32, b"b" * 32) == hashlib.sha256(b"\x01" + b"a" * 32 + b"b" * 32).digest()
    )


def test_all_tree_sizes_through_twenty_have_valid_proofs():
    for size in range(21):
        tree = MerkleTree(f"entry-{i}" for i in range(size))
        if size == 0:
            assert tree.root == hashlib.sha256(b"").hexdigest()
        for index in range(size):
            proof = tree.inclusion_proof(index)
            assert MerkleTree.verify_inclusion(f"entry-{index}", index, size, proof, tree.root)
            assert not MerkleTree.verify_inclusion("tampered", index, size, proof, tree.root)
            if proof:
                assert not MerkleTree.verify_inclusion(
                    f"entry-{index}", index, size, proof[:-1], tree.root
                )
        for old_size in range(size + 1):
            old = MerkleTree(f"entry-{i}" for i in range(old_size))
            proof = tree.consistency_proof(old_size)
            assert MerkleTree.verify_consistency(old_size, size, old.root, tree.root, proof)
            if proof:
                altered = ["00" * 32, *proof[1:]]
                assert not MerkleTree.verify_consistency(
                    old_size, size, old.root, tree.root, altered
                )


def test_empty_tree_consistency_proofs_reject_malformed_values():
    empty = MerkleTree()
    populated = MerkleTree(["first"])
    assert MerkleTree.verify_consistency(0, 0, empty.root, empty.root, [])
    assert not MerkleTree.verify_consistency(0, 0, empty.root, populated.root, [])
    assert MerkleTree.verify_consistency(0, 1, empty.root, populated.root, [])
    assert not MerkleTree.verify_consistency(0, 1, empty.root, populated.root, ["00" * 32])
    assert not MerkleTree.verify_consistency(0, 1, "11" * 32, populated.root, [])


def test_non_power_of_two_and_incremental_append():
    tree = MerkleTree()
    for i in range(13):
        tree.append({"i": i})
    rebuilt = MerkleTree({"i": i} for i in range(13))
    assert tree.root == rebuilt.root
    assert len(tree.inclusion_proof(12)) <= 4


def _dept(store, secret):
    event = sign_event(secret, 0, "{}")
    store.add_member(event["pubkey"], "dept", "department")


def test_event_and_log_commit_in_same_transaction_and_detect_tampering(tmp_path):
    store = Store(str(tmp_path / "log.db"))
    secret = secrets.token_hex(32)
    _dept(store, secret)
    event = sign_event(secret, 1, "notice")
    assert store.add_event(event)
    assert len(store.transparency_tree().entries) == 1
    assert store.transparency_audit() == []
    store.db.execute("DELETE FROM events WHERE id=?", (event["id"],))
    store.db.commit()
    assert any("MISSING_FROM_DATABASE" in issue for issue in store.transparency_audit())
    store.close()


def test_audit_detects_modified_event_and_removed_log_entry(tmp_path):
    store = Store(str(tmp_path / "mutations.db"))
    secret = secrets.token_hex(32)
    _dept(store, secret)
    first = sign_event(secret, 1, "one")
    second = sign_event(secret, 1, "two")
    store.add_event(first)
    store.add_event(second)
    store.db.execute(
        "UPDATE events SET raw=? WHERE id=?",
        (json.dumps({**first, "content": "rewritten"}), first["id"]),
    )
    store.db.commit()
    assert any("EVENT_MODIFIED" in issue for issue in store.transparency_audit())
    store.db.execute("DELETE FROM transparency_entries WHERE event_id=?", (second["id"],))
    store.db.commit()
    assert any("MISSING_LOG_ENTRY" in issue for issue in store.transparency_audit())
    store.close()


def test_audit_detects_reordered_log_entries(tmp_path):
    store = Store(str(tmp_path / "reorder.db"))
    secret = secrets.token_hex(32)
    _dept(store, secret)
    events = [sign_event(secret, 1, text) for text in ("first", "second")]
    for event in events:
        store.add_event(event)
    first, second = store.db.execute(
        "SELECT entry_index FROM transparency_entries ORDER BY entry_index"
    ).fetchall()
    store.db.execute(
        "UPDATE transparency_entries SET entry_index=99 WHERE entry_index=?", (first[0],)
    )
    store.db.execute(
        "UPDATE transparency_entries SET entry_index=0 WHERE entry_index=?", (second[0],)
    )
    store.db.execute("UPDATE transparency_entries SET entry_index=1 WHERE entry_index=99")
    store.db.commit()
    assert any("LOG_ENTRY_MODIFIED" in issue for issue in store.transparency_audit())
    store.close()


def test_failed_log_insert_rolls_back_post(tmp_path):
    store = Store(str(tmp_path / "rollback.db"))
    secret = secrets.token_hex(32)
    _dept(store, secret)
    store.db.execute(
        "CREATE TRIGGER reject_log BEFORE INSERT ON transparency_entries "
        "BEGIN SELECT RAISE(ABORT,'forced failure'); END"
    )
    store.db.commit()
    event = sign_event(secret, 1, "notice")
    try:
        store.add_event(event)
        raise AssertionError("expected transaction failure")
    except sqlite3.IntegrityError:
        pass
    assert not store.has_event(event["id"])
    assert store.transparency_tree().size == 0
    store.close()


def test_calendar_replacement_retains_both_commitments(tmp_path):
    store = Store(str(tmp_path / "calendar.db"))
    secret = secrets.token_hex(32)
    _dept(store, secret)
    old = sign_event(secret, 31922, "old", [["d", "festival"]], 1000)
    new = sign_event(secret, 31922, "new", [["d", "festival"]], 1001)
    assert store.add_event(old)
    assert store.add_event(new)
    assert store.transparency_tree().size == 2
    assert any("SUPERSEDED_CALENDAR_VERSION" in issue for issue in store.transparency_audit())
    store.close()


def test_nip09_event_is_logged_but_does_not_delete_target(tmp_path):
    store = Store(str(tmp_path / "delete.db"))
    secret = secrets.token_hex(32)
    _dept(store, secret)
    post = sign_event(secret, 1, "notice")
    assert store.add_event(post)
    deletion = sign_event(secret, 5, "", [["e", post["id"]]])
    assert store.add_event(deletion)
    assert store.has_event(post["id"])
    assert store.transparency_tree().size == 2
    deletion_entry = store.db.execute(
        "SELECT entry_json FROM transparency_entries WHERE event_id=?", (deletion["id"],)
    ).fetchone()
    assert json.loads(deletion_entry["entry_json"])["type"] == "deletion"
    assert store.transparency_audit() == []
    store.close()


def test_signed_tree_head_verification_detects_tampering():
    head = sign_tree_head(8, "ab" * 32, 123456, secrets.token_hex(32))
    assert verify_tree_head(head)
    for changed in (
        {**head, "tree_size": 9},
        {**head, "root_hash": secrets.token_hex(32)},
        {**head, "event": {**head["event"], "sig": "00" * 64}},
    ):
        assert not verify_tree_head(changed)


def test_audit_detects_corrupted_persisted_checkpoint(tmp_path):
    store = Store(str(tmp_path / "bad-head.db"))
    head = store.save_tree_head(secrets.token_hex(32))
    store.db.execute(
        "UPDATE signed_tree_heads SET signature=? WHERE key_id=?",
        ("00" * 64, head["event"]["pubkey"]),
    )
    store.db.commit()
    assert any("INVALID_CHECKPOINT" in issue for issue in store.transparency_audit())
    store.close()


def test_store_recovers_persisted_log_after_restart(tmp_path):
    path = str(tmp_path / "restart.db")
    store = Store(path)
    secret = secrets.token_hex(32)
    _dept(store, secret)
    event = sign_event(secret, 1, "durable")
    store.add_event(event)
    root = store.transparency_tree().root
    store.close()
    reopened = Store(path)
    assert reopened.transparency_tree().root == root
    assert reopened.transparency_audit() == []
    reopened.close()


def test_kind5_does_not_change_acceptance_of_its_target(tmp_path):
    store = Store(str(tmp_path / "future-delete.db"))
    secret = secrets.token_hex(32)
    _dept(store, secret)
    post = sign_event(secret, 1, "published later")
    deletion = sign_event(secret, 5, "", [["e", post["id"]]])
    assert store.add_event(deletion)
    assert store.add_event(post)
    assert store.has_event(post["id"])
    assert store.transparency_tree().size == 2
    store.close()


def test_moderation_actions_are_committed_and_audited(tmp_path):
    store = Store(str(tmp_path / "moderation-actions.db"))
    secret = secrets.token_hex(32)
    _dept(store, secret)
    post = sign_event(secret, 1, "moderated")
    assert store.add_event(post)

    assert store.set_hidden(post["id"], True, post["pubkey"])
    entry = json.loads(
        store.db.execute(
            "SELECT entry_json FROM transparency_entries ORDER BY entry_index DESC LIMIT 1"
        ).fetchone()[0]
    )
    assert entry["pubkey"] == post["pubkey"]
    assert entry["event_id"] == post["id"]
    assert entry["type"] == "moderation-hide"
    assert store.transparency_audit() == []

    store.db.execute(
        "UPDATE transparency_entries SET entry_json=? WHERE entry_index=?",
        (json.dumps({**entry, "pubkey": "0" * 64}), entry["index"]),
    )
    store.db.commit()
    assert any("MODERATION_ENTRY_MODIFIED" in problem for problem in store.transparency_audit())
    store.close()


def test_concurrent_checkpoint_creation_is_serialized_across_connections(tmp_path):
    path = str(tmp_path / "concurrent-checkpoint.db")
    first = Store(path)
    secret = secrets.token_hex(32)
    _dept(first, secret)
    event = sign_event(secret, 1, "checkpoint race")
    assert first.add_event(event)
    second = Store(path)
    seed = secrets.token_hex(32)
    barrier = Barrier(2)

    def checkpoint(store):
        barrier.wait()
        return store.save_tree_head(seed)

    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            heads = list(pool.map(checkpoint, (first, second)))
        assert heads[0] == heads[1]
        assert first.db.execute("SELECT count(*) FROM signed_tree_heads").fetchone()[0] == 1
        assert first.transparency_audit() == []
    finally:
        second.close()
        first.close()


def test_existing_database_is_migrated_and_legacy_events_are_marked(tmp_path):
    path = str(tmp_path / "existing.db")
    secret = secrets.token_hex(32)
    event = sign_event(secret, 31922, "pre-transparency", [["d", "legacy-event"]])
    db = sqlite3.connect(path)
    db.executescript(
        "CREATE TABLE events (id TEXT PRIMARY KEY,pubkey TEXT NOT NULL,created_at INTEGER NOT NULL,"
        "kind INTEGER NOT NULL,raw TEXT NOT NULL,replacement_key TEXT);"
        "CREATE TABLE members (pubkey TEXT PRIMARY KEY,handle TEXT NOT NULL UNIQUE,"
        "role TEXT NOT NULL,"
        "joined_at INTEGER NOT NULL);"
        "CREATE TABLE relay_state (key TEXT PRIMARY KEY,value TEXT NOT NULL);"
        "CREATE TABLE signed_tree_heads (tree_size INTEGER PRIMARY KEY,root_hash TEXT NOT NULL,"
        "timestamp INTEGER NOT NULL,key_id TEXT NOT NULL,signature TEXT NOT NULL);"
        "PRAGMA user_version=1;"
    )
    db.execute(
        "INSERT INTO events VALUES(?,?,?,?,?,NULL)",
        (event["id"], event["pubkey"], event["created_at"], event["kind"], json.dumps(event)),
    )
    db.commit()
    db.close()

    migrated = Store(path)
    assert migrated.db.execute(
        "SELECT 1 FROM legacy_events WHERE event_id=?", (event["id"],)
    ).fetchone()
    assert migrated.transparency_proof(event["id"]) is None
    assert migrated.transparency_audit() == []
    columns = {row["name"] for row in migrated.db.execute("PRAGMA table_info(signed_tree_heads)")}
    assert "public_key" in columns
    migrated.close()


def test_checkpoint_loop_signs_tree_head_on_timeout(tmp_path, monkeypatch):
    import asyncio

    from chaupal.app import checkpoint_loop
    from chaupal.config import Settings

    signing_key = secrets.token_hex(32)
    monkeypatch.setenv("CHAUPAL_TRANSPARENCY_SIGNING_KEY", signing_key)
    db_path = str(tmp_path / "loop.db")
    store = Store(db_path)
    try:
        secret = secrets.token_hex(32)
        event = sign_event(secret, 31922, "loop event", [["d", "loop-1"]])
        assert store.add_event(event)
        settings = Settings(
            db_path=db_path,
            transparency_checkpoint_entries=1,
            transparency_checkpoint_seconds=300,
        )

        async def run():
            stop = asyncio.Event()
            task = asyncio.create_task(
                checkpoint_loop(store, settings, stop, interval_seconds=0.01)
            )
            for _ in range(50):
                if store.latest_tree_head() is not None:
                    break
                await asyncio.sleep(0.01)
            stop.set()
            await task

        asyncio.run(run())
        head = store.latest_tree_head()
        assert head is not None
        assert head["tree_size"] == 1
    finally:
        store.close()


def test_set_hidden_address_logs_moderation_entries(store):
    author = secrets.token_hex(32)
    admin = secrets.token_hex(32)
    admin_pubkey = sign_event(admin, 1, "key")["pubkey"]
    event = sign_event(author, 31922, "calendar event", [["d", "slot-1"]])
    assert store.add_event(event)
    address = f"31922:{event['pubkey']}:slot-1"

    assert store.set_hidden_address(address, True, admin_pubkey)
    assert store.set_hidden_address(address, False, admin_pubkey)

    rows = store.db.execute(
        "SELECT entry_json FROM transparency_entries ORDER BY entry_index"
    ).fetchall()
    entries = [json.loads(row["entry_json"]) for row in rows]
    assert [entry["type"] for entry in entries[1:]] == ["moderation-hide", "moderation-unhide"]
    assert all(entry["event_id"] == address for entry in entries[1:])
    assert all(entry["pubkey"] == admin_pubkey for entry in entries[1:])
