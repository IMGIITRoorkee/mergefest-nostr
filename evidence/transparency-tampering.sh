#!/bin/sh
set -eu

repo_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
demo_dir=$(mktemp -d)
trap 'rm -rf "$demo_dir"' EXIT
export CHAUPAL_DB="$demo_dir/relay.db"
export CHAUPAL_TRUSTED_CHECKPOINT="$demo_dir/trusted.json"
python_bin="$repo_dir/server/.venv/bin/python"
export CHAUPAL_TRANSPARENCY_SIGNING_KEY=$("$python_bin" -c 'import secrets; print(secrets.token_hex(32))')

cd "$repo_dir/server"
"$python_bin" - <<'PY'
from chaupal.events import sign_event
from chaupal.store import Store

store = Store(__import__("os").environ["CHAUPAL_DB"])
secret = __import__("secrets").token_hex(32)
profile = sign_event(secret, 0, "{}")
store.add_member(profile["pubkey"], "maths-dept", "department")
notice = sign_event(secret, 1, "The mid-semester schedule is unchanged.")
store.add_event(notice)
print(f"Demo notice id: {notice['id']}")
store.close()
PY
echo '$ python -m chaupal.transparency audit'
"$python_bin" -m chaupal.transparency audit
echo '$ python -m chaupal.transparency checkpoint save'
"$python_bin" -m chaupal.transparency checkpoint save
echo '$ sqlite3 relay.db "DELETE FROM events WHERE kind=1"  # simulated with Python sqlite3'
"$python_bin" - <<'PY'
import os
import sqlite3

db = sqlite3.connect(os.environ["CHAUPAL_DB"])
db.execute("DELETE FROM events WHERE kind=1")
db.commit()
print("SQL DELETE completed; transparency_entries was not changed.")
PY
echo '$ python -m chaupal.transparency audit'
if "$python_bin" -m chaupal.transparency audit; then
  echo 'ERROR expected audit to report the missing database event'
  exit 1
else
  echo 'Audit exit code 1 is expected for the missing event.'
fi
echo '$ python -m chaupal.transparency checkpoint verify'
"$python_bin" -m chaupal.transparency checkpoint verify
echo 'The DB row is missing, but the signed log is unchanged; checkpoint verification passes.'
echo '$ sqlite3 relay.db "UPDATE transparency_entries SET entry_json=entry_json||\"x\""  # simulated with Python sqlite3'
"$python_bin" - <<'PY'
import os
import sqlite3

db = sqlite3.connect(os.environ["CHAUPAL_DB"])
db.execute("UPDATE transparency_entries SET entry_json=entry_json || 'x'")
db.commit()
print("SQL UPDATE altered the committed log leaf.")
PY
echo '$ python -m chaupal.transparency checkpoint verify'
if "$python_bin" -m chaupal.transparency checkpoint verify; then
  echo 'ERROR expected checkpoint verification to detect log tampering'
  exit 1
else
  echo 'Checkpoint exit code 1 is expected after the log leaf was altered.'
fi
