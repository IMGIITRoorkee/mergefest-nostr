# Transparency log

The relay maintains an append-only Merkle log for department, club, and bhawan notes (Nostr kind 1), date-based and time-based calendar events (31922 and 31923), and accepted kind-5 events. Kind-5 events are logged and audited without applying deletion behavior. Student notes remain outside this initial log. Existing database events are marked legacy at activation and are not evaluated for timestamp discrepancies.

Each entry is canonical JSON with sorted keys, compact separators, UTF-8 encoding, and schema `chaupal-transparency-entry` version 1. Fields include the sequence index, event type and kind, event ID, author key, author `created_at`, independent relay `first_seen_at`, an optional calendar `d` identifier, and SHA-256 commitment to the canonical complete signed event. Post content and signatures are not stored in the entry. The leaf is `SHA256(0x00 || canonical_entry_bytes)`; internal nodes are `SHA256(0x01 || left || right)`. The empty tree root is SHA-256 of the empty byte string. Non-power-of-two trees use the RFC 6962 largest power-of-two split rule. Inclusion and consistency proofs use the RFC audit-path algorithms.

Accepted event insertion, its log entry, and the PR #77 multi-process feed row use one SQLite transaction (`BEGIN IMMEDIATE` through the store transaction context). SQLite recovery therefore restores all three or none after a crash. Tree heads are generated from committed rows. On restart the ordered entries rebuild the tree. The first successful database initialization records pre-existing events as legacy.

Checkpoint creation also takes SQLite's cross-process write lock before reading the tree and selecting the prior signed head. Concurrent workers therefore sign a committed snapshot in order; identical snapshots reuse the existing matching head. A crash before commit rolls back the new head as one transaction. Process-level tests cover concurrent checkpoint workers, event insertion racing a checkpoint, interruption and restart.

## Deletion, moderation, and event updates

Accepted kind-5 events are retained, logged, and checked by the audit. Their referenced events remain in the database; deletion behavior belongs to the separate NIP-09 issue. Existing admin hide/unhide routes and NIP-98 authorization remain unchanged. Each action adds a moderation entry containing the admin public key, target event ID, action, and timestamp. Calendar replacements remain separate log entries; the current event is shown in feeds and audits identify superseded versions.

## Signed tree heads

A tree head is published as a signed Nostr kind-30078 event, with its size and root in the content and identifying tags. Configure a dedicated 32-byte Nostr private key as `CHAUPAL_TRANSPARENCY_SIGNING_KEY` (hex) through deployment secrets. Never put it in SQLite or source control. Every signed head is retained in SQLite and published to the relay as a normal Nostr event. The worker creates one after 100 new entries or 60 seconds by default, whichever comes first; configure these with `CHAUPAL_TRANSPARENCY_CHECKPOINT_ENTRIES` and `CHAUPAL_TRANSPARENCY_CHECKPOINT_SECONDS`. The browser verifies Nostr signatures and stores its last checked head in local storage. For each later head it checks the RFC 6962 consistency proof, and warns on rollback, a conflicting root, or an invalid extension. Independent clients can retain and gossip old signed heads.

Checkpoint generation serializes snapshot and insertion under a SQLite `BEGIN IMMEDIATE` transaction. If another process has already signed the same tree size/root with the same key, it reuses that head instead of inserting a timestamp-only duplicate. Checkpoint timestamps never move backward: a wall-clock value earlier than the latest saved head is clamped to the prior timestamp. Wall-clock time still relies on host UTC synchronization. The service cannot independently prove that the host clock is correct; operators must monitor NTP/chrony synchronization and pause checkpointing when the host reports unsynchronized time. The 300-second backdate threshold is a display warning threshold, not a clock-health detector.

## API and CLI

`GET /api/transparency/{event_id}` returns the entry, inclusion path, root and checkpoint, or a legacy, pending, missing, unsupported, invalid, or inconsistent state. Related moderation entries include their own inclusion proofs. Browser code checks event commitments, moderation action commitments, Merkle inclusion paths, and Nostr checkpoint signatures. Inclusion means the relay committed to the event; it does not establish that the post is true. A timestamp warning appears when relay first-seen time exceeds author time by more than `CHAUPAL_TRANSPARENCY_BACKDATE_SECONDS` (default 300 seconds). This discrepancy is not proof of malicious backdating.

Run from `server/`:

```sh
python -m chaupal.transparency audit
python -m chaupal.transparency checkpoint save
python -m chaupal.transparency checkpoint verify
```

`CHAUPAL_DB` selects the live database. `CHAUPAL_TRUSTED_CHECKPOINT` selects the independent checkpoint file (default `trusted-tree-head.json`). `checkpoint save` signs and saves the current head; keep that file outside the relay database and back it up independently. `checkpoint verify` never changes it and checks that the current log consistently extends it. Exit code 0 means the check passed, 1 reports an integrity problem, and 2 means the operation could not be completed (for example, missing checkpoint or signing configuration).

Proofs contain at most 17 hashes for 100,000 leaves, or 544 bytes of SHA-256 sibling hashes before JSON overhead. The relay clock and signing key remain trust assumptions. This log cannot prove author identity beyond Nostr key control, delivery to every client, factual correctness, or what happened before logging activation. Direct removal from the events table remains detectable even when the corresponding historical commitment is intact.

## Checks

The server tests include tree sizes 0 through 20, membership proof tampering, rollback, direct deletion, calendar replacement, kind-5 audit entries, Nostr signature tampering, and multi-process checkpoint/restart races. Run `cd server && pytest`, `ruff check .`, and `ruff format --check .`; run `cd web && npm test && npm run build && npm run lint` for the web app.
