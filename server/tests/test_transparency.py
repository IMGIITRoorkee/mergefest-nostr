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


def test_nip09_deletion_keeps_commitments(tmp_path):
    store = Store(str(tmp_path / "delete.db"))
    secret = secrets.token_hex(32)
    _dept(store, secret)
    post = sign_event(secret, 1, "notice")
    assert store.add_event(post)
    deletion = sign_event(secret, 5, "", [["e", post["id"]]])
    assert store.add_event(deletion)
    assert not store.has_event(post["id"])
    assert not store.add_event(post)
    assert store.transparency_tree().size == 2
    assert store.transparency_proof(post["id"])["deleted_by"]["deletion_event_id"] == deletion["id"]
    assert any("AUTHORIZED_NIP09_DELETION" in issue for issue in store.transparency_audit())
    store.close()


def test_signed_tree_head_verification_detects_tampering():
    head = sign_tree_head(8, "ab" * 32, 123456, secrets.token_hex(32))
    assert verify_tree_head(head)
    for changed in (
        {**head, "tree_size": 9},
        {**head, "root_hash": secrets.token_hex(32)},
        {**head, "signature": "00" * 64},
    ):
        assert not verify_tree_head(changed)


def test_audit_detects_corrupted_persisted_checkpoint(tmp_path):
    store = Store(str(tmp_path / "bad-head.db"))
    head = store.save_tree_head(secrets.token_hex(32))
    store.db.execute(
        "UPDATE signed_tree_heads SET signature=? WHERE key_id=?",
        ("00" * 64, head["key_id"]),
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


def test_signing_key_rotation_requires_and_records_old_key_transition(tmp_path):
    store = Store(str(tmp_path / "rotation.db"))
    old_seed, new_seed = secrets.token_hex(32), secrets.token_hex(32)
    store.save_tree_head(old_seed)
    try:
        store.save_tree_head(new_seed)
        raise AssertionError("rotation without old-key proof must fail")
    except ValueError as error:
        assert "PREVIOUS_SIGNING_KEY" in str(error)
    store.save_tree_head(new_seed, old_seed)
    transition = store.db.execute("SELECT * FROM signing_key_transitions").fetchone()
    assert transition is not None
    assert store.latest_tree_head()["key_id"] == transition["new_key_id"]
    assert store.transparency_audit() == []
    store.close()


def test_deletion_request_prevents_later_acceptance_of_its_author_event(tmp_path):
    store = Store(str(tmp_path / "future-delete.db"))
    secret = secrets.token_hex(32)
    _dept(store, secret)
    post = sign_event(secret, 1, "published later")
    deletion = sign_event(secret, 5, "", [["e", post["id"]]])
    assert store.add_event(deletion)
    assert not store.add_event(post)
    assert not store.has_event(post["id"])
    assert (
        store.db.execute(
            "SELECT deletion_event_id FROM deleted_events WHERE event_id=?", (post["id"],)
        ).fetchone()[0]
        == deletion["id"]
    )
    store.close()


def test_moderation_reasons_are_committed_and_audited(tmp_path):
    store = Store(str(tmp_path / "moderation-reasons.db"))
    secret = secrets.token_hex(32)
    _dept(store, secret)
    post = sign_event(secret, 1, "moderated")
    assert store.add_event(post)

    assert store.set_hidden(post["id"], True, post["pubkey"], "harassment")
    entry = json.loads(
        store.db.execute(
            "SELECT entry_json FROM transparency_entries ORDER BY entry_index DESC LIMIT 1"
        ).fetchone()[0]
    )
    assert entry["reason"] == "harassment"
    assert entry["pubkey"] == post["pubkey"]
    assert store.transparency_audit() == []

    store.db.execute(
        "UPDATE transparency_entries SET entry_json=? WHERE entry_index=?",
        (json.dumps({**entry, "reason": "privacy"}), entry["index"]),
    )
    store.db.commit()
    assert any("MODERATION_ENTRY_MODIFIED" in problem for problem in store.transparency_audit())
    store.close()


def test_reasonless_legacy_moderation_entry_remains_compatible(tmp_path):
    store = Store(str(tmp_path / "legacy-moderation.db"))
    actor = secrets.token_hex(32)
    target = "f" * 64
    commitment = hashlib.sha256(f"moderation:{actor}:{target}:True:0".encode()).hexdigest()
    entry = {
        "schema": "chaupal-transparency-entry",
        "version": 1,
        "index": 0,
        "type": "moderation-hide",
        "event_id": target,
        "kind": 1,
        "pubkey": actor,
        "created_at": 100,
        "first_seen_at": 100,
        "event_commitment": commitment,
    }
    encoded = json.dumps(entry, sort_keys=True, separators=(",", ":"))
    store.db.execute(
        "INSERT INTO transparency_entries "
        "(entry_index,event_id,entry_json,first_seen_at,event_hash) VALUES(?,?,?,?,?)",
        (0, "moderation:0", encoded, 100, commitment),
    )
    store.db.commit()
    assert store.transparency_audit() == []
    assert store.transparency_proof(target)["entry"].get("reason") is None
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
