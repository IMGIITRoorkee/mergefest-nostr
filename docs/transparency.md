# Transparency log

The relay maintains an append-only Merkle log for department, club, and bhawan notes (Nostr kind 1), date-based and time-based calendar events (31922 and 31923), and accepted NIP-09 deletion events (kind 5). Student notes remain outside this initial log. Existing database events are marked legacy at activation and are not evaluated for timestamp discrepancies.

Each entry is canonical JSON with sorted keys, compact separators, UTF-8 encoding, and schema `chaupal-transparency-entry` version 1. Fields include the sequence index, event type and kind, event ID, author key, author `created_at`, independent relay `first_seen_at`, an optional calendar `d` identifier, and SHA-256 commitment to the canonical complete signed event. Post content and signatures are not stored in the entry. The leaf is `SHA256(0x00 || canonical_entry_bytes)`; internal nodes are `SHA256(0x01 || left || right)`. The empty tree root is SHA-256 of the empty byte string. Non-power-of-two trees use the RFC 6962 largest power-of-two split rule. Inclusion and consistency proofs use the RFC audit-path algorithms.

Accepted event insertion, its log entry, and the PR #77 multi-process feed row use one SQLite transaction (`BEGIN IMMEDIATE` through the store transaction context). SQLite recovery therefore restores all three or none after a crash. Tree heads are generated from committed rows. On restart the ordered entries rebuild the tree. The first successful database initialization records pre-existing events as legacy.

Checkpoint creation also takes SQLite's cross-process write lock before reading the tree and selecting the prior signed head. Concurrent workers therefore sign a committed snapshot in order; identical snapshots reuse the existing matching head. A crash before commit rolls back the new head and any key transition as one transaction. Process-level tests cover concurrent checkpoint workers, event insertion racing a checkpoint, interruption and restart, and signing-key rotation.

## Deletion, moderation, and event updates

An accepted kind-5 event is retained and logged. Only referenced events whose author matches the deletion event author are removed from the events table; tombstones prevent those IDs being accepted again. The historical transparency entry remains. Audits report an authorized deletion explicitly, and still report unexplained database removal separately. Admin hide/unhide operations require a NIP-98 signature over the exact action URL and append a moderation control entry; they do not remove event rows or commitments. Hide reasons are restricted to `spam`, `harassment`, `privacy`, or `other`; unhide uses `restored`. The reason category, admin public key, target event ID, action, and timestamp are committed in the transparency entry. Free-form text is intentionally not accepted, to avoid publishing sensitive personal details. Calendar replacements remain separate log entries; the current event is shown in feeds and audits identify superseded versions.

## Signed tree heads

A tree head is stable JSON containing version, tree size, root hash, and timestamp, signed with Ed25519. The public key is returned with the head; its SHA-256 digest is the key identifier. Configure a dedicated 32-byte seed as `CHAUPAL_TRANSPARENCY_SIGNING_KEY` (hex) through deployment secrets. Never put it in SQLite or source control. The implementation uses `cryptography` when installed and OpenSSL as a minimal-host fallback. Every signed head is retained in SQLite. The worker creates one after 100 new entries or 60 seconds by default, whichever comes first; configure these with `CHAUPAL_TRANSPARENCY_CHECKPOINT_ENTRIES` and `CHAUPAL_TRANSPARENCY_CHECKPOINT_SECONDS`. The browser verifies that the included key signed each head, but that key is self-published by the relay. Students should compare its fingerprint and retain checkpoints through a separately trusted channel before relying on it. A valid signature cannot prevent a relay from signing conflicting views. Independent checkpoint retention and gossip are required to detect split views.

Checkpoint generation serializes snapshot, signing-key transition checks, and insertion under a SQLite `BEGIN IMMEDIATE` transaction. If another process has already signed the same tree size/root with the same key, it reuses that head instead of inserting a timestamp-only duplicate. Checkpoint timestamps never move backward: a wall-clock value earlier than the latest saved head is clamped to the prior timestamp. Wall-clock time still relies on host UTC synchronization. The service cannot independently prove that the host clock is correct; operators must monitor NTP/chrony synchronization and pause checkpointing when the host reports unsynchronized time. The 300-second backdate threshold is a display warning threshold, not a clock-health detector.

Changing the signing seed changes the key identifier. To rotate, configure the new seed as `CHAUPAL_TRANSPARENCY_SIGNING_KEY` and the old seed temporarily as `CHAUPAL_TRANSPARENCY_PREVIOUS_SIGNING_KEY`. The relay records a transition signed by the old Ed25519 key that names the new public key; a rotation without the old key is refused. The public transitions are available at `/api/transparency/keys`, and audits verify their signatures. Historical heads and public keys remain retained.

## API and CLI

`GET /api/transparency/{event_id}` returns the entry, inclusion path, root and checkpoint, or a legacy, pending, missing, deleted, unsupported, invalid, or inconsistent state. Related moderation entries include their own inclusion proofs. Browser code checks event commitments, moderation reason commitments, Merkle inclusion paths, and checkpoint signatures. Inclusion means the relay committed to the event; it does not establish that the post is true. A timestamp warning appears when relay first-seen time exceeds author time by more than `CHAUPAL_TRANSPARENCY_BACKDATE_SECONDS` (default 300 seconds). This discrepancy is not proof of malicious backdating.

Run from `server/`:

```sh
python -m chaupal.transparency audit
python -m chaupal.transparency checkpoint save
python -m chaupal.transparency checkpoint verify
```

`CHAUPAL_DB` selects the live database. `CHAUPAL_TRUSTED_CHECKPOINT` selects the independent checkpoint file (default `trusted-tree-head.json`). `checkpoint save` signs and saves the current head; keep that file outside the relay database and back it up independently. `checkpoint verify` never changes it and checks that the current log consistently extends it. Exit code 0 means the check passed, 1 reports an integrity problem, and 2 means the operation could not be completed (for example, missing checkpoint or signing configuration).

Proofs contain at most 17 hashes for 100,000 leaves, or 544 bytes of SHA-256 sibling hashes before JSON overhead. The relay clock and signing key remain trust assumptions. This log cannot prove author identity beyond Nostr key control, delivery to every client, factual correctness, or what happened before logging activation. Direct removal from the events table remains detectable even when the corresponding historical commitment is intact.

## Checks

The server tests include tree sizes 0 through 20, membership proof tampering, rollback, direct deletion, calendar replacement, NIP-09 deletion, Ed25519 signature tampering, and multi-process checkpoint/restart races. Run `cd server && pytest`, `ruff check .`, and `ruff format --check .`; run `cd web && npm test && npm run build && npm run lint` for the web app.
