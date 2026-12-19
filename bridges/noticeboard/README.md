# Noticeboard bridge

Reads a noticeboard every minute and posts each new notice on Chaupal, signed by its department's key, so anyone can check who it came from.

`noticeboard.py` is a small **made-up** noticeboard to try it with. During MergeFest, never point the bridge at a real one.

## Run it

The bridge uses the server's code, so set up the server first, as in [CONTRIBUTING.md](../../CONTRIBUTING.md), and activate its venv in every terminal below. Then install the bridge, in this folder:

```sh
pip install -e .
```

### 1. Add the departments

Each department needs a key, and its public key must be a member of the relay. `python -m chaupal.seed` already adds `maths-dept` and prints its secret key.

To add another, make a key pair in `server/`, then register the public key:

```sh
python -c "import secrets; from chaupal.events import public_key; s = secrets.token_hex(32); print('secret:', s); print('public:', public_key(s))"
python -m chaupal.members add physics-dept --role department --pubkey <public key>
```

### 2. Write the keys file

Save the secret keys as JSON **outside this repo**, for example as `chaupal-keys.json` in your home folder:

```json
{
  "maths-dept": "<secret key, 64 hex characters>",
  "physics-dept": "<secret key, 64 hex characters>"
}
```

Anyone who can read this file can post as these departments, so never commit it or share it.

### 3. Start everything

```sh
# Terminal 1, in server/: the relay
uvicorn chaupal.app:create_app --factory

# Terminal 2, in bridges/noticeboard/: the made-up noticeboard
uvicorn noticeboard:create_app --factory --port 8001

# Terminal 3, in bridges/noticeboard/: the bridge
python bridge.py --keys "$HOME/chaupal-keys.json"
```

To add or edit notices while it runs, open <http://127.0.0.1:8001/docs> and use "Try it out" on `POST /notices` or `PUT /notices/{id}`. An edit replaces the whole notice, except that leaving out `time` keeps the old one. The noticeboard forgets your changes when it restarts.

| Option | Default | What it is |
| --- | --- | --- |
| `--keys` | none, required | The keys file |
| `--feed` | `http://127.0.0.1:8001/notices` | Where to read notices |
| `--relay` | `ws://127.0.0.1:8000` | Where to post them |
| `--db` | `bridge.db` | What the bridge has posted or still has to |

## Keep `bridge.db`

It remembers which notices were posted and which post came first for each. Without it the bridge can't tell that a notice was edited, and may post notices again. If it's damaged, the bridge stops instead of starting a new one: restore a copy.

It holds signed posts but no secret keys.

## What it does

**Posts each notice once.** A post is signed and saved before it's sent, and only that saved copy is ever sent. If the bridge stops before noting that the relay accepted a post, it sends the same post again, and the relay answers `duplicate` and keeps one copy.

**Dates posts when it first sees the notice.** So a notice that went up while the bridge was stopped still reaches apps that caught up in the meantime, which only ask for posts newer than what they have. The post ends with the noticeboard's own time, like "Posted on the noticeboard on 14 Dec 2026 at 10:00 IST".

**Corrects edited notices.** If the department, title, text, PDF link or time changes, it posts a new note starting "Correction:", with an `e` tag for the first post. If the department changed, the new department signs it. The bridge only sees the noticeboard once a minute, so two quick edits become one correction.

**Waits out an outage.** If the feed or the relay is down, it tries again after 1 minute, then 2, 4, 8 and at most 15. The other one carries on as normal, and saved posts go out in order afterwards. To try straight away, restart the bridge.

**Skips what it can't post.** Each problem is logged once per run, and the other notices still go out:

| In the log | What to do |
| --- | --- |
| `there is no key for physics-dept` | Add the key to the keys file and restart the bridge |
| `the relay refused notice ...: restricted: only members can post here` | Register the public key in the message (step 1). The bridge tries again by itself. |
| `skipped notice ...` with any other reason | Fix the notice on the noticeboard |

Run one bridge for each `bridge.db`.

## What it doesn't do yet

**Posts held up by the relay keep their first date.** A post is dated when it's signed and saved, and changing the date would mean signing a new post, so it could appear twice. So if the relay was down or refused a post for a while, the post appears below newer ones when it finally goes out, and anyone whose app reconnected in the meantime won't see it until they reload.

**Taken-down notices stay up.** If a notice is removed from the noticeboard, the bridge does nothing and its post stays on Chaupal. The relay can't delete posts yet.

## Tests

In this folder, with the venv active:

```sh
pytest
ruff check .
ruff format --check .
```
