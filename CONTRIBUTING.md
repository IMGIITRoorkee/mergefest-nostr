# Contributing

Chaupal is a campus noticeboard on Nostr, meant for students checking their phone between classes.
It is part of MergeFest 2026 by IMG, IIT Roorkee, so think about those students when you build something: is it quick, is it clear, and can they trust what they see?

## Setup

You need Git, Python 3.10 or newer and Node 22.13 or newer (Node 24 is easiest).
Check with `python --version` and `node --version`.
On Linux and macOS the command may be `python3` instead of `python`; on Ubuntu you may also need `sudo apt install python3-venv`.

Fork the repo on GitHub, then clone your fork:

```sh
git clone https://github.com/<your-username>/mergefest-nostr.git
cd mergefest-nostr
git remote add upstream https://github.com/IMGIITRoorkee/mergefest-nostr.git
```

### Server

In one terminal:

```sh
cd server
python -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"
python -m chaupal.seed
uvicorn chaupal.app:create_app --factory --reload
```

On Windows in PowerShell, activate with `.venv\Scripts\Activate.ps1` instead.
If PowerShell says running scripts is disabled, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once and try again.
In Command Prompt, use `.venv\Scripts\activate.bat`.

`python -m chaupal.seed` fills `chaupal.db` with made-up clubs, students and posts, and prints each one's secret key, so you can post as them from the web app's "I have a key" box.
Run `python -m chaupal.seed --reset` to start again from scratch.

Check it's working: <http://127.0.0.1:8000/.well-known/nostr.json> should list six handles.

Activate the venv again whenever you open a new terminal in `server/`.
Your prompt shows `(.venv)` when it's active.

The server reads a few settings from environment variables, all optional:

| Variable | Default | What it does |
| --- | --- | --- |
| `CHAUPAL_DB` | `chaupal.db` | Where the database is |
| `CHAUPAL_NAME` | `Chaupal` | The relay's name in its information document |
| `CHAUPAL_OPEN_JOIN` | `1` | Lets anyone join through the web app. Set to `0` to turn it off. |
| `CHAUPAL_MAX_MESSAGE_BYTES` | `65536` | Bigger messages are refused |
| `CHAUPAL_MAX_LIMIT` | `500` | The most events one filter can ask for |
| `CHAUPAL_MAX_QUEUE` | `256` | A client with more new events than this waiting to be sent is disconnected |
| `CHAUPAL_OAUTH_AUTHORIZE_URL`, `CHAUPAL_OAUTH_TOKEN_URL`, `CHAUPAL_OAUTH_USERINFO_URL` | empty | The institute's login provider: its authorize, token and userinfo addresses |
| `CHAUPAL_OAUTH_CLIENT_ID`, `CHAUPAL_OAUTH_CLIENT_SECRET` | empty | The client the provider knows Chaupal as |
| `CHAUPAL_OAUTH_REDIRECT_URI` | empty | This server's `/api/auth/callback`, exactly as registered with the provider |
| `CHAUPAL_WEB_URL` | `/` | Where the browser goes after signing in |
| `CHAUPAL_SECRET` | empty | Keys the institute's account ids before they're stored. Required, at least 32 characters, whenever sign-in is configured. **Set it once and never change it:** every stored id would stop matching, and everyone could link a second key. |
| `CHAUPAL_MAX_EVENTS_PER_MINUTE` | `30` | Events one key can post in any 60 seconds. One connection gets the same, whatever keys it uses. |
| `CHAUPAL_MAX_SUBSCRIPTIONS` | `20` | Subscriptions one connection can have open |
| `CHAUPAL_MAX_FILTERS` | `10` | Filters one `REQ` can have |
| `CHAUPAL_METRICS_TOKEN` | unset | Enable [per-worker Prometheus metrics](README.md#monitoring-the-relay) with this bearer token |
| `CHAUPAL_SYNC_PUBKEY` | unset | On the primary, allow this backup's 64-character hex public key to read private data and upload signed events |

### Joining with the institute's account

With `CHAUPAL_OPEN_JOIN=0` and all the `CHAUPAL_OAUTH_*` settings set, joining needs a sign-in first. The web app then shows "Sign in with your institute account". Each account can link one key, and each key one account. Nothing about the account is shown on the site or in the relay's data, only a keyed form of it in the database.

Try it on your own computer with the fake provider, which asks you to pick one of three made-up accounts (no passwords):

```sh
# in server/, with the venv active, in a second terminal
python -m chaupal.fake_provider      # listens on http://127.0.0.1:9000
```

Then start the server with:

```sh
export CHAUPAL_OPEN_JOIN=0
export CHAUPAL_SECRET=$(python -c "import secrets; print(secrets.token_hex(32))")
export CHAUPAL_OAUTH_AUTHORIZE_URL=http://127.0.0.1:9000/authorize
export CHAUPAL_OAUTH_TOKEN_URL=http://127.0.0.1:9000/token
export CHAUPAL_OAUTH_USERINFO_URL=http://127.0.0.1:9000/userinfo
export CHAUPAL_OAUTH_CLIENT_ID=chaupal-dev
export CHAUPAL_OAUTH_CLIENT_SECRET=chaupal-dev-secret
export CHAUPAL_OAUTH_REDIRECT_URI=http://localhost:8000/api/auth/callback
export CHAUPAL_WEB_URL=http://localhost:5173/
uvicorn chaupal.app:create_app --factory --reload
```

The fake provider is for trying things out only. Don't run it where other people can reach it.

If someone loses their key (a cleared browser, a new phone), their institute account is still linked to the old one, so joining again says "this institute account already has a key". After checking who's asking, an admin can free the account with `python -m chaupal.members unlink <handle>` (or their npub, if they're no longer a member). Then they can sign in and join with a new key. A banned key can't be unlinked: unban it first if that person should be able to join again.

### Keeping a backup relay in sync

Use a dedicated Nostr key pair. Set `CHAUPAL_SYNC_PUBKEY` on the primary and restart it.
Give only the backup's sync job the matching hex secret in `CHAUPAL_SYNC_SECRET`.
Keep it out of the checkout and command history.

On the backup, point `CHAUPAL_DB` at the backup relay's own SQLite file.
Start with an empty database and set `CHAUPAL_OPEN_JOIN=0` on that relay.
The primary controls members, roles, banned keys, reserved handles and which posts, profiles
and calendar events are hidden. Each sync copies these settings, reports and hidden events
privately. Hidden profiles and calendar events stay hidden across edits until restored.

From `server/` with the virtual environment active, run:

```sh
python -m chaupal.sync wss://relay.example
```

For local testing, use `ws://127.0.0.1:8000`. Elsewhere use TLS and preserve the public host and
scheme through any reverse proxy so the signed URLs match.
Schedule one run every five minutes, avoiding overlap. If a run stops, rerun the command.
It compares stored IDs again and transfers missing events in both directions.
Check the skipped count and stderr for rejected events. A scan over 100,000 candidates fails
instead of silently syncing part of the database.

If the primary loses its database, stop syncing. Restore a consistent SQLite backup of the
secondary on the primary and start a fresh secondary. The command refuses to replace an
existing backup's roster when the primary's database identity changes.

### Changing the database

Every table, index and column comes from the list in `server/chaupal/migrations.py`. `Store` runs the ones a database is missing when it opens it, so nobody has to do anything by hand. To change the schema, add a migration at the end:

```py
def _add_pinned(db: sqlite3.Connection) -> None:
    db.execute("ALTER TABLE events ADD COLUMN pinned_at INTEGER")

MIGRATIONS = [
    ...
    Migration("pinned posts", _add_pinned),
]
```

Then add its name to `test_merged_migrations_keep_their_place`. Never edit, move or remove a migration that's already on `main`: databases that ran it won't run it again.

A migration's number is its place in the list. If another pull request adds one first, you'll get a merge conflict: keep both, with yours last. Your own `chaupal.db` already ran yours under the old number, so the server will refuse it. Make a new one with `python -m chaupal.seed --reset`.

**Old relay processes keep running after yours changes the database,** until they're restarted too. So:

- Old code must still be able to write. New tables are fine. New columns must allow `NULL` or have a default. Don't rename or drop anything, or add a constraint that old code can break.
- New code must cope with rows that old code writes afterwards. An empty new column means "not worked out yet", not "none".
- Old code must be able to read what new code writes.
- Don't hold the write lock for more than a second or two. Others give up after 5. Try it on a database with a few hundred thousand posts, and if it's slow, fill the column in small batches outside the migration.
- Name the columns in every `INSERT`, so it keeps working when someone adds one.
- Use `db.execute()`, not `executescript()` or `commit()`. The migration and its number are saved together, so a crash leaves nothing half done.

If a change can't follow these, split it over two releases if you can: first add the new column and write both, then remove the old one once nobody runs the old code. If you can't, use `Migration("name", function, needs_stop=True)`. The relay won't run it by itself. It asks for every process to be stopped first ([how](server/README.md#upgrade-a-running-relay)).

The same goes for what a backup relay reads from `/api/sync/snapshot`, since the two can be on different versions. Adding a field is fine. The code that reads a new field has to work without it, and leave what the backup already has as it is.

The tests upgrade databases made by old commits, in `server/tests/old_databases/`. After your migration, they have to end up the same as a new database.

### Web app

In another terminal:

```sh
cd web
npm ci
npm run dev
```

Then open <http://localhost:5173>.
The web app needs the server running: it talks to the relay on port 8000, and Vite passes `/api` and `/.well-known` on to it.

To try it on your phone, connect the phone to the same Wi-Fi, run `npm run dev -- --host`, start the server with `uvicorn chaupal.app:create_app --factory --reload --host 0.0.0.0`, and open the Network address Vite prints (usually the one starting with 192.168).

### Talking to the relay by hand

For server work it helps to send Nostr messages yourself.
Any WebSocket client works, for example [websocat](https://github.com/vi/websocat):

```sh
websocat ws://localhost:8000
["REQ", "test", {"kinds": [1], "limit": 2}]
```

You'll get two `EVENT` messages and then `["EOSE","test"]`.
You can also connect other Nostr apps to `ws://localhost:8000`.

### Several local relays

The web app can post to several relays and read people from their own relays (NIP-65).
To try that without public relays, run more copies of our relay, each with its own database and port.
In two more terminals in `server/`, with the venv active:

```sh
CHAUPAL_DB=relay-b.db CHAUPAL_NAME="Relay B" uvicorn chaupal.app:create_app --factory --port 8001
CHAUPAL_DB=relay-c.db CHAUPAL_NAME="Relay C" uvicorn chaupal.app:create_app --factory --port 8002
```

In PowerShell, set the variables first: `$env:CHAUPAL_DB="relay-b.db"; $env:CHAUPAL_NAME="Relay B"`, then run the `uvicorn` command.

Each copy only takes posts from its own members.
To post there as a seeded account, add its key on that copy too, for example `CHAUPAL_DB=relay-b.db python -m chaupal.members add meera --role student --pubkey <npub>`.
Then add `ws://localhost:8001` and `ws://localhost:8002` under "Relays" in the web app.

With all three running, `npm run test:relays` in `web/` checks posting and reading across them.
`npm test` doesn't need them.

### Learning Nostr

You don't need to know Nostr before starting.
Read the "How it works" part of the [README](README.md), then [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md), which is short and covers almost everything the relay does.
Many issues link the NIP they're about; read it before you start.

## Checks

Run these before pushing.
CI runs the same ones on your pull request.

```sh
# in server/, with the venv active
pytest
ruff check .
ruff format --check .

# in web/
npm test
npm run lint
npm run typecheck
npm run format:check
npm run build
```

`ruff format .` and `npm run format` fix the formatting of your files, so run them if the format check fails and commit what they change.

## Picking an issue

Issues are labelled [easy](https://github.com/IMGIITRoorkee/mergefest-nostr/labels/easy), [medium](https://github.com/IMGIITRoorkee/mergefest-nostr/labels/medium) and [hard](https://github.com/IMGIITRoorkee/mergefest-nostr/labels/hard).
This repo is mostly medium and hard work: there are only a few easy issues, meant as a way in.
If you're new to Nostr, read NIP-01 and get the relay running before asking for a medium issue.

Comment on an open issue to ask for it, and wait to be assigned before starting.
If the issue asks for a proposal, post your plan as a comment first and wait for a maintainer to agree.
Follow the MergeFest rules at <https://mergefest.channeli.in>.

Each issue ends with "Done when", what has to work before it's merged, and "Attach", what to put in the pull request to show it.

Start each issue on a new branch from an up-to-date `main`:

```sh
git checkout main
git pull upstream main
git checkout -b relative-times
```

## Pull requests

- One issue per pull request, from a branch in your fork.
- The pull request must close that issue (`Closes #12`), and you must be assigned to it. CI fails without it.
- The title says what the pull request does, e.g. "Show relative times on posts". It becomes the commit message when merged, so leave out issue numbers and prefixes like `feat:`.
- If it isn't finished yet, open it as a draft.
- Add or update tests when you change behaviour: `server/tests/` with pytest, `web/test/` with Vitest.
- Changes to the web app need screenshots, before and after if you changed something that was already there, and a screen recording if anything moves or updates live.
- Changes to the server need the messages or API calls you sent and what came back.
- Fill in every section of the pull request template: a **Summary** that shows the change as a diff, tree or diagram, **Evidence** as a before and after, and the **Merge Danger** (can a revert undo it, and what could break).

## Review

Every pull request needs two things before it can be merged:

- **CI passes.** The `CI passed` and `Linked issue` checks must be green.
- **A maintainer approves it.** Maintainers are listed in [`.github/CODEOWNERS`](.github/CODEOWNERS) and are asked to review automatically, along with this repo's reviewers, when you open the pull request or mark it ready.

Reviewers may ask for changes. Push new commits to the same branch instead of opening a new pull request, reply to every comment, and resolve a conversation only once you've dealt with it. A new push dismisses earlier approvals, so ask for a re-review when you're done. Maintainers squash-merge, so your pull request title becomes the commit message.

## Ground rules

- **Never put a real secret key anywhere in this repo,** not in code, tests, issues or pull requests, and not even one you only used for testing. Tests make fresh keys each time they run.
- **Only made-up people.** Seed data and tests use invented names. Never add a real person's name, enrolment number, phone number or email address.
- **Don't commit `chaupal.db`.** It's in `.gitignore`; everyone makes their own with the seed command.
- **Talk to other relays only on purpose.** Develop against your own local relay. Public Nostr relays are run by other people and carry content nobody here moderates.

## Reporting bugs and security issues

To report a bug, open an issue with the bug report template and say what you did, what you expected and what happened.

Don't open a public issue for a security problem, such as a way to leak data or run code you shouldn't. Message a maintainer from [`.github/CODEOWNERS`](.github/CODEOWNERS) privately instead.

## AI tools

You can use AI tools, but say which ones in the pull request, and be ready to explain every line of your code.
