# Chaupal relay backups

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

The command opens the snapshot with `Store` and runs `PRAGMA integrity_check`.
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
4. On success, restart the relay with its original `CHAUPAL_DB` and worker settings.
   SQLite recreates the WAL and shared-memory files. Check a known post and member
   before resuming sync jobs. If replacing the primary from a secondary, follow the
   [sync recovery instructions](../CONTRIBUTING.md#keeping-a-backup-relay-in-sync).

## Housekeeping and reclaiming disk space

The relay runs periodic background housekeeping to delete NIP-40 expired events and
rows that belong only to them, preventing `chaupal.db`, backups and sync snapshots
from growing indefinitely.

### What is deleted and what is kept

- **Deleted:**
  - Expired events (`expires_at <= now`), along with their `event_tags` (via
    `ON DELETE CASCADE`)
  - Moderation metadata for expired post IDs (`hidden_posts` and `hide_reasons`)
  - Likes (`kind 7`) whose last `e` tag (NIP-25) targets an expired event, because
    the target can no longer be fetched or displayed
  - Poll votes (`kind 1018`) targeting an expired poll, because the poll and its
    results are no longer available
  - Reports (`kind 1984`) whose `a` tag resolves to an expired replaceable slot, or
    whose `e` tag targets an expired event (when no live slot replaces it), because
    the reported event can no longer be served to moderators
  - Workshop registrations and pending signup tickets for expired `kind 31923`
    events. If a club extends the workshop after cleanup, attendees must sign
    up again. Extending it before cleanup preserves their seats.
- **Kept:**
  - Each relay keeps expired IDs and the last expired timestamp and ID per
    replaceable slot. These small records grow over time. They prevent late writes
    and backup uploads from restoring dependent rows or older versions, while
    allowing newer edits (lowest ID wins a timestamp tie).
  - Non-expired events and events without an `expiration` tag
  - Replies (`kind 1` with an `e` tag referencing an expired post), because replies
    are standalone posts that remain readable and may still hold their own context
  - `hidden_slots`, because a moderation hide on a replaceable slot (`kind:pubkey:d`)
    must stay in effect if the author later publishes a new version
  - `p`-only user reports and reports pointing at a slot that has a live newer event

### Multi-process coordination and batching

When running multiple relay workers (`uvicorn --workers 4`), they share a lease in
the `relay_state` table (`key = 'housekeeping'`). Only one process sweeps at a time,
and each delete batch and vacuum step runs in a short transaction with a short busy
timeout (`0.25s`) and a pause between batches so live writes are not held up behind
`BUSY_SECONDS`. If a worker crashes while holding the lease, another worker takes
over once the lease expires.

Housekeeping is controlled by two optional environment variables:

| Variable | Default | What it does |
| --- | --- | --- |
| `CHAUPAL_HOUSEKEEPING_INTERVAL` | `300` | Seconds between completed housekeeping sweeps |
| `CHAUPAL_HOUSEKEEPING_BATCH_SIZE` | `100` | Maximum events deleted in one write transaction |

### Reclaiming disk space

Deleting rows in SQLite marks pages as free rather than shrinking the file immediately.
Running a full online `VACUUM` is avoided because it takes an exclusive write lock
across the entire database (blocking all posts) and requires roughly twice the
database size in free disk space.

- **New databases** are created with `PRAGMA auto_vacuum = INCREMENTAL` before WAL
  mode is initialized. After deleting expired rows, housekeeping frees pages in small
  batches with `PRAGMA incremental_vacuum(100)` followed by a non-blocking
  `PRAGMA wal_checkpoint(PASSIVE)` so the file shrinks on disk without blocking writes.
- **Existing databases** created before this change have `auto_vacuum = NONE`.
  Housekeeping still deletes expired rows and SQLite reuses those freed pages for
  future writes (halting unbounded growth). To shrink an existing database file and
  switch it to incremental auto-vacuum, take a backup first, stop **all** relay
  workers, and run:

  ```sh
  sqlite3 /srv/chaupal/chaupal.db "PRAGMA auto_vacuum = INCREMENTAL; VACUUM;"
  ```

  Then restart the relay as usual.
