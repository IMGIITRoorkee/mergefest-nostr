# Chaupal relay upgrades and backups

## Upgrade the relay

Run the commands from `server/` with the virtual environment active. Set
`CHAUPAL_DB` to the same absolute path for the command and all workers. For
a fresh installation, run `python -m chaupal.migrations` before starting the relay.
For local development, `python -m chaupal.seed` also prepares a new database.

If a release changes the schema, use this order.

1. [Back up the database](#back-up-a-running-relay) and keep the old release.
2. Stop all workers, the supervisor and sync jobs. If writes continued during
   the backup, take a final snapshot before changing the database.
3. Install the new release and run `python -m chaupal.migrations` once. It
   reports the previous and current versions. A second command waits for the
   SQLite writer lock, then checks the version again. If the upgrade fails,
   leave workers stopped, correct the error and rerun the command.
4. Start the workers, check a known post and member, then resume sync.
   A backup relay has its own database. Upgrade it separately and keep sync
   paused until both ends can read the same snapshot format.

Restart workers one at a time only for releases with the same schema version.
Code released before the version check cannot detect a newer database.
To roll back a schema change, restore the pre-upgrade snapshot with the
matching release. Writes after that snapshot will be lost.

| Process | Database older than code | Database newer than code |
| --- | --- | --- |
| Relay, `members`, `sync` | Stop and request migration | Stop and request matching code or an older backup |
| `python -m chaupal.migrations` | Apply pending changes | Refuse to downgrade |
| `python -m chaupal.backup` | Copy as-is | Copy as-is |

A missing database counts as version 0. Workers never create it on startup.
Run the upgrade before launching a supervisor so it cannot repeatedly restart
workers that refused a mismatched database.

## Back up a running relay

From `server/` with the virtual environment active, use the same `CHAUPAL_DB` as the
relay (default `chaupal.db`, relative to the working directory). For example, on Linux:

```sh
export CHAUPAL_DB=/srv/chaupal/chaupal.db
python -m chaupal.backup /mnt/backups/chaupal-2026-12-21.db
```

Use a new filename in an existing private directory. Keep a copy on a separate disk.
Protect the drive because the database includes membership data and hidden posts.

Leave all workers running. Copying the live database file directly can miss committed
writes in the `-wal` file. SQLite's online backup reads a single snapshot while posts
continue. Later posts will be in the next backup. Allow space for the copy and for
the live WAL to grow until the snapshot finishes.

The command checks the snapshot with SQLite’s `PRAGMA integrity_check` and reports
its schema version without upgrading it.
It publishes the verified file with a hard link when possible. On drives such as
FAT32 or exFAT it exclusively creates a new file and copies the snapshot into it.
Allow space for two copies on those drives. Neither method overwrites an existing file.

Wait for the `Verified` message and save the event and member counts for restore.
The fallback marks a copy in progress with a sibling file named `<path>.partial`.
Never restore a backup with that marker. Ctrl+C removes an unfinished copy. After
a forced kill, confirm the process has stopped before setting aside any marked
copy and removing its marker and abandoned `.chaupal-backup-*` working directory.
Retry with a fresh filename.

## Restore with the relay stopped

1. Stop **all** relay workers, their supervisor, sync jobs and other processes using the
   database. Keep them stopped until verification finishes. Use the relay service account
   and confirm the database path. Restoring rolls data back to the snapshot time.
2. Move the old database and its matching `-wal`, `-shm` and `-journal` files together
   into a fresh directory for rollback. Never mix them with the backup. Keep the backup
   itself unchanged. For the paths above, run the following in a POSIX shell:

   ```sh
   (
     set -eu
     db=/srv/chaupal/chaupal.db
     saved=/mnt/backups/chaupal-2026-12-21.db
     test ! -e "$saved.partial"
     test -s "$saved"
     old=$(mktemp -d /srv/chaupal/before-restore.XXXXXX)
     echo "Rollback directory: $old"
     for file in "$db" "$db-wal" "$db-shm" "$db-journal"; do
       if [ -e "$file" ]; then mv "$file" "$old/"; fi
     done
     umask 077
     cp "$saved" "$db"
     CHAUPAL_DB="$db" python -m chaupal.backup "$old/restore-check.db"
   )
   ```

3. Compare the printed counts with the original backup output. If any command fails or
   counts differ, keep the relay stopped. Move the attempted restore and its sidecars
   aside, then return the original database and its own sidecars from the rollback
   directory. Leave `restore-check.db` there.
4. Run `CHAUPAL_DB=/srv/chaupal/chaupal.db python -m chaupal.migrations` with
   the release you plan to start. Check that the printed path matches the restored
   copy from step 2. This upgrades an older snapshot and leaves
   the saved backup untouched. If the version is newer, install matching code
   or restore an older snapshot. Keep workers stopped on failure.
5. On success, restart the relay with its original `CHAUPAL_DB` and worker settings.
   SQLite recreates the WAL and shared-memory files. Check a known post and member
   before resuming sync jobs. If replacing the primary from a secondary, follow the
   [sync recovery instructions](../CONTRIBUTING.md#keeping-a-backup-relay-in-sync).

## Housekeeping and reclaiming disk space

The relay runs periodic background housekeeping to delete NIP-40 expired events and
rows that belong only to them, preventing `chaupal.db`, backups and sync snapshots
from growing indefinitely.

### What is deleted and what is kept

- **Deleted:**
  - Events expired for more than 30 days, except hidden slots, along with their `event_tags` (via
    `ON DELETE CASCADE`)
  - Moderation metadata for expired post IDs (`hidden_posts` and `hide_reasons`)
  - Likes (`kind 7`) whose last `e` tag (NIP-25) targets an expired event, because
    the target can no longer be fetched or displayed
  - Poll votes (`kind 1018`) targeting an expired poll, because the poll and its
    results are no longer available
  - Reports and dismissals when the target is removed. Public queries enforce
    expiry immediately, but moderators can review late reports for 30 days.
    Hidden addresses stay until unhidden, including across edits.
  - Club approvals (kind 4550) in the same transaction as the post, because
    their content includes a copy of it.
  - Workshop registrations and pending signup tickets for expired `kind 31923`
    events. If a club extends the workshop after cleanup, attendees must sign
    up again. Extending it before cleanup preserves their seats.
- **Kept:**
  - Each relay keeps swept IDs for another 30 days to reject late dependent
    writes. After that, an old dependent event can arrive again. The expired
    original still fails its own expiration check.
  - Per replaceable slot, expiry retains the winning timestamp and ID indefinitely.
    A lower ID can win a tie. Author deletion blocks the entire timestamp,
    so its inclusive cutoff is stored separately.
  - Non-expired events and events without an `expiration` tag
  - Replies (`kind 1` with an `e` tag referencing an expired post), because replies
    are standalone posts that remain readable and may still hold their own context
  - `hidden_slots`, because a moderation hide on a replaceable slot (`kind:pubkey:d`)
    must stay in effect if the author later publishes a new version
  - `p`-only user reports and reports pointing at a slot that has a live newer event

### Coordination and disk usage

One conditional update of the last start time lets one worker begin per
interval (CHAUPAL_HOUSEKEEPING_INTERVAL, default 300 seconds). It scans
reports once outside the write transaction. Each batch selects up to
CHAUPAL_HOUSEKEEPING_BATCH_SIZE expired events (default 100). Dependent
likes, votes and reports can take additional batches. Approvals always
go with their target. The worker waits 150 ms between batches.

SQLite reuses freed pages for later writes. The relay does not run VACUUM
or force checkpoints. The file can stay the same size.

## Club pages (NIP-72)

Clubs, bhawans, and departments can publish a NIP-72 community definition (`kind 34550`) listing their moderators (`["p", "<pubkey>", "", "moderator"]`). Any member can submit posts (`kind 1111`) referencing the community, and listed moderators approve them with `kind 4550`.

- On live client writes, the relay enforces role checks for `kind 34550` and verifies that `kind 4550` approvals come from a currently listed moderator and reference a `kind 1111` post belonging to the same club.
- Out-of-order backup uploads skip stateful cross-event lookups, and the web app always re-checks approvals against the club's latest `kind 34550`.
- Hiding a `kind 1111` post (`ID_MODERATED_KINDS`) also suppresses any `kind 4550` approvals referencing it in both queries and live broadcasts.
- Because Chaupal allows public reads without NIP-42 client auth, the web app filters pending posts on read; third-party Nostr clients querying the relay directly can still see unapproved `kind 1111` events.
