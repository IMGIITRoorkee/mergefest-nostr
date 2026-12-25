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

The command counts the snapshot's events and members and runs `PRAGMA integrity_check`.
It keeps the version of the database, so a backup made just before an upgrade still opens
with the old code. It also works on a database from newer code, and says so.
It publishes the verified file with a hard link when possible. On drives such as
FAT32 or exFAT it exclusively creates a new file and copies the snapshot into it.
Allow space for two copies on those drives. Neither method overwrites an existing file.

Wait for the `Verified` message and save the event and member counts and the version for
restore.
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

   If the backup is older than the code, the relay upgrades it when it starts. If it's
   newer, `python -m chaupal.migrations --check` says so: update the code first.

3. Compare the printed counts with the original backup output. If any command fails or
   counts differ, keep the relay stopped. Move the attempted restore and its sidecars
   aside, then return the original database and its own sidecars from the rollback
   directory. Leave `restore-check.db` there.
4. On success, restart the relay with its original `CHAUPAL_DB` and worker settings.
   SQLite recreates the WAL and shared-memory files. Check a known post and member
   before resuming sync jobs. If replacing the primary from a secondary, follow the
   [sync recovery instructions](../CONTRIBUTING.md#keeping-a-backup-relay-in-sync).

## Upgrade a running relay

Old and new relay processes can share the database, so you can restart them one at a time.

1. Make a backup with the old code.
2. Update the code, then check that it can use the database. This changes nothing:

   ```sh
   python -m chaupal.migrations --check
   ```

   | It says | Do this |
   | --- | --- |
   | The relay will upgrade it when it starts | Go on to step 3 |
   | An upgrade can't run while other processes use it | Stop every relay process and sync job, run `python -m chaupal.migrations`, then start them again. The command refuses while anything still has the database open. |
   | A newer Chaupal has upgraded it | This code is older than the database. Update it, or restore an older backup. |

3. Restart the processes one at a time. The first new one upgrades the database, and any others
   that start meanwhile wait for it, for up to a minute.

Once it's upgraded, processes that are already running keep working, but old code can't start on
the database again. With `--workers`, uvicorn keeps restarting a worker that refuses to start, so
run the check first. To go back to the old code, [restore](#restore-with-the-relay-stopped) the
backup from step 1. Posts made since then are lost.

Relays from before this check existed don't refuse a newer database. Stop them all before
upgrading from a version before 3 (the check prints the version): they save posts without the
tags and expiry that newer processes rely on. The upgrade repairs the posts they had already
saved, but not ones they save after it.

A backup relay has its own database, so it can be on a different version from the primary.
Upgrade it the same way.
