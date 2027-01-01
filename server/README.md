# Chaupal relay upgrades and backups

## Upgrade the relay

Run the commands from `server/` with the virtual environment active. Set
`CHAUPAL_DB` to the same absolute path for the command and all workers. For
a fresh installation, run `python -m chaupal.migrations` before starting the relay.
For local development, `python -m chaupal.seed` also prepares a new database.

**Version 6 is the first release that understands rolling schema upgrades.**
Stop all workers to upgrade from version 5 or earlier. The first rolling schema
upgrade is a compatible change *after* version 6.

SQLite stores the schema version in `PRAGMA user_version` and the oldest worker
version it supports in the `min_worker_version` entry of `relay_state`. A worker
(including the members and sync commands) starts when its version falls between
these numbers, inclusive. A missing or invalid minimum blocks startup. A missing
database or an older schema requires migration first.

### Rolling upgrade

Use this path only when **every** pending migration is marked `compatible=True`
in `chaupal/migrations.py`. For example, a new column with a default can be safe
when old writers omit it and new readers accept the default. Wait until the
last old writer has stopped before backfilling values it could not supply.

1. [Back up the database](#back-up-a-running-relay) and keep the old release.
2. With the old workers still running, run `python -m chaupal.migrations` once
   from the new release. If asked to stop workers, answer `no` and follow the
   offline procedure below.
3. Replace one worker at a time. Check a known member and a new post before
   continuing. Old workers can restart because the minimum has not changed.
   To roll back, put the previous workers back without downgrading the database.

### Offline upgrade

Use this path for any incompatible step, including a rename, removal or change
that old writers cannot maintain. Startup checks cannot stop running workers.

1. Stop all workers, supervisors, sync jobs and other writers. Take a
   [final backup](#back-up-a-running-relay) and keep the matching release.
2. Run `python -m chaupal.migrations` once from the new release. Confirm with
   `yes` only after all workers have stopped. A blank answer, EOF or `no`
   cancels without applying any steps. On failure, keep workers stopped,
   correct the error and retry.
3. Start the new workers and check a known post and member. Upgrade backup
   relays separately. Resume sync only when both ends use the same snapshot format.
4. To roll back across an incompatible step, stop all writers and restore the
   pre-upgrade snapshot with the matching release. Later writes will be lost.

Each incompatible migration raises the minimum to its own version. The schema,
backfills and both version numbers commit together. The migration command refuses
to downgrade even if old workers are allowed to start. A fresh installation or
a repeat run at the current version needs no confirmation.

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
   copy from step 2. Confirm that workers are stopped if prompted. This upgrades
   an older snapshot and leaves the saved backup untouched. If the version is newer,
   install matching code or restore an older snapshot. Keep workers stopped on failure.
5. On success, restart the relay with its original `CHAUPAL_DB` and worker settings.
   SQLite recreates the WAL and shared-memory files. Check a known post and member
   before resuming sync jobs. If replacing the primary from a secondary, follow the
   [sync recovery instructions](../CONTRIBUTING.md#keeping-a-backup-relay-in-sync).

## Club pages (NIP-72)

Clubs, bhawans, and departments can publish a NIP-72 community definition (`kind 34550`) listing their moderators (`["p", "<pubkey>", "", "moderator"]`). Any member can submit posts (`kind 1111`) referencing the community, and listed moderators approve them with `kind 4550`.

- On live client writes, the relay enforces role checks for `kind 34550` and verifies that `kind 4550` approvals come from a currently listed moderator and reference a `kind 1111` post belonging to the same club.
- Out-of-order backup uploads skip stateful cross-event lookups, and the web app always re-checks approvals against the club's latest `kind 34550`.
- Hiding a `kind 1111` post (`ID_MODERATED_KINDS`) also suppresses any `kind 4550` approvals referencing it in both queries and live broadcasts.
- Because Chaupal allows public reads without NIP-42 client auth, the web app filters pending posts on read; third-party Nostr clients querying the relay directly can still see unapproved `kind 1111` events.
