# Chaupal

Chaupal (चौपाल) is the village square where people gather to share news. This one is a campus square on [Nostr](https://nostr.com): every club, bhawan, department and student posts with their own key, so anyone can check who really said what.

![The web app: a feed of posts from clubs, a bhawan and students, each with a verified tick](docs/screenshot.png)

## Why

11:40 pm, two days before mid-sems. A screenshot lands in your bhawan group: "Maths mid-sem postponed to Monday. Official." By midnight it has been forwarded forty times, and half your wing has closed their notes.

It was fake. Nobody can tell who wrote it, because a screenshot carries no name, only a font that looks official.

On Chaupal, every post is signed with its author's key. The tick next to "Department of Mathematics" doesn't mean the post *looks* official: it means the department's key signed it, and your browser checked the signature. A forged post simply has no valid signature.

## Where it's going

- Sign in once with your institute account and get a verified handle.
- Pages for every club, bhawan and department, and one tap to follow all the clubs in your bhawan.
- Notices with their PDF attached, and events you can add straight to your calendar.
- Paste any forwarded message into an "Is this real?" box and find out who actually signed it, if anyone did.
- Club accounts that pass from one secretary to the next without anyone handing over a password.

Your posts aren't locked in here either. Any Nostr app in the world can read Chaupal, and your key works on every other Nostr relay, so your identity stays yours after you graduate.

Each of these is an issue you can pick up. The better it gets during MergeFest, the sooner students will be using what you built.

## How it works

Nostr has three ideas:

1. **You are a key pair**, not an account on a server. Your public key (`npub1...`) is who you are, and your secret key (`nsec1...`) signs everything you post.
2. **Every post is a signed JSON event.** Anyone can check it came from that key and wasn't changed.
3. **Relays** are servers that store events and pass them on over a WebSocket.

```json
{
  "id": "<hash of everything below>",
  "pubkey": "<the author's public key>",
  "created_at": 1765000000,
  "kind": 1,
  "tags": [["t", "quiz"]],
  "content": "General quiz this Friday, 6 pm, LHC.",
  "sig": "<signature of the id, made with the author's secret key>"
}
```

Chaupal's relay has one rule of its own: **anyone can read, only members can post.** A member is a key that has a handle on this server. The list of handles is published at `/.well-known/nostr.json`, which is how the web app knows who gets a tick.

The protocol is split into short numbered documents called [NIPs](https://github.com/nostr-protocol/nips). Chaupal supports these so far:

| NIP | What it is |
| --- | --- |
| [01](https://github.com/nostr-protocol/nips/blob/master/01.md) | Events, signatures, and the `EVENT` / `REQ` / `CLOSE` messages |
| [05](https://github.com/nostr-protocol/nips/blob/master/05.md) | Handles like `meera@server`, checked through `nostr.json` |
| [11](https://github.com/nostr-protocol/nips/blob/master/11.md) | The relay's information document |
| [98](https://github.com/nostr-protocol/nips/blob/master/98.md) | Signing HTTP requests with your key, used to join |

## What's in here

| Folder | What it is |
| --- | --- |
| [`server/`](server) | The relay, in Python with FastAPI and SQLite. It checks every event's signature, stores events, answers subscriptions and decides who may post. Also serves `nostr.json` and the join endpoint. |
| [`web/`](web) | The web app, in React and TypeScript with [nostr-tools](https://github.com/nbd-wtf/nostr-tools). Join with a handle, read the feed, post. |
| [`bridges/noticeboard/`](bridges/noticeboard) | A small program that posts notices from a noticeboard, signed by their department, with a made-up noticeboard to try it on. |

| Server file | Does |
| --- | --- |
| `chaupal/events.py` | Works out an event's id and checks its signature |
| `chaupal/filters.py` | Decides whether an event matches a subscription's filter |
| `chaupal/store.py` | Saves events and members in SQLite |
| `chaupal/relay.py` | Handles each WebSocket message |
| `chaupal/auth.py` | Checks signed HTTP requests (NIP-98) |
| `chaupal/app.py` | The FastAPI app that ties it together |
| `chaupal/seed.py` | Made-up clubs, students and posts for trying things out |

## Run it

You need Python 3.10 or newer and Node 22.13 or newer.

```sh
# Terminal 1: the relay
cd server
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\Activate.ps1
pip install -e ".[dev]"
python -m chaupal.seed
uvicorn chaupal.app:create_app --factory --reload

# Terminal 2: the web app
cd web
npm ci
npm run dev
```

Then open <http://localhost:5173>. [CONTRIBUTING.md](CONTRIBUTING.md) has the details, including Windows and trying it on your phone.

The relay listens on `ws://localhost:8000`, so you can also point any other Nostr app at it.

To use more than one CPU core, run several relay processes on the same database:

```sh
python -m chaupal.migrations
uvicorn chaupal.app:create_app --factory --workers 4
```

They behave like one relay: a post sent to any of them reaches subscribers on all of them, hiding a post updates feeds on all of them, and you can restart them one at a time when the database version stays the same. For a schema change, [stop all workers and migrate once](server/README.md#upgrade-the-relay) before starting the new release. `python scripts/multiprocess_demo.py` (in `server/`) shows this by killing one in the middle of a burst of posts.

From `server/`, run `python -m chaupal.backup snapshot.db` to save a verified copy while the relay is running. See [backing up and restoring the relay](server/README.md) before replacing a database.

## Monitoring the relay

`GET /metrics` is off by default (404). Set `CHAUPAL_METRICS_TOKEN` to a private random
token before starting the relay. Send it in the bearer header over HTTPS or localhost.
Missing or incorrect credentials return 401.

```sh
curl -H "Authorization: Bearer $CHAUPAL_METRICS_TOKEN" http://127.0.0.1:8000/metrics
```

Each scrape shows **only the worker that answered**. With `--workers 4` on one port,
successive scrapes can reach different workers. For relay-wide totals, run the workers
on separate ports sharing the same database and scrape each one as a separate Prometheus
target. Sum the gauges and add the per-worker rates. Counters reset on restart.
With the token set, `python scripts/multiprocess_demo.py` prints the first worker's
metrics before disconnecting its clients.

Event counts include WebSocket posts and individual backup uploads. A duplicate gets
`OK true` but counts under `reason="duplicate"` because no new event was saved.
REQ timing ends when the worker sends EOSE. Divide the rate of
`chaupal_req_duration_seconds_sum` by the rate of `chaupal_req_duration_seconds_count`
for the mean time per completed request.

## Moderating posts

Set `CHAUPAL_ADMINS` to a comma-separated list of public keys in hex before starting the relay. Leave it empty to give nobody admin access. Never put secret keys in this setting.

Signed-in members can choose **Report** below a post. Admins can open **Review reports**, refresh the list, and hide or unhide posts. The count is per distinct reporter. Hiding keeps the original post in SQLite so it can be restored.

If you run a reverse proxy, preserve the public host and scheme for signed admin requests. The web feed uses subscription IDs starting with `chaupal-feed:` to receive `["VISIBILITY", subscription_id, version]` over the existing relay WebSocket. A changed version triggers a fresh query, including after a disconnect. Run one relay process for live updates. Older versions of the relay can serve stored reports and hidden posts. Do not run them against a moderated database.

## Club signer (optional)

Clubs can share posting access without sharing a secret key by running the separate NIP-46 remote signer process (`chaupal.signer`). Club secret keys are encrypted at rest in a separate SQLite database (`CHAUPAL_SIGNER_DB`) using a 32-byte hex master key (`CHAUPAL_SIGNER_KEY`) and never leave the signer.

Generate `CHAUPAL_SIGNER_KEY` **once** and save it (for example in a `.env` file or secret store). Running the generator again creates a different key that cannot decrypt clubs already in `CHAUPAL_SIGNER_DB`, and the signer will refuse to start if the key does not match the database.

From `server/`:

```sh
# Generate once and save the output:
python -c 'import secrets; print(secrets.token_hex(32))'

export CHAUPAL_SIGNER_KEY="<saved-64-char-hex-key>"
export CHAUPAL_SIGNER_DB="signer.db"
export CHAUPAL_RELAY_URL="ws://127.0.0.1:8000"
export CHAUPAL_ADMINS="<relay-admin-pubkey-hex>"

# Create a club key with an initial secretary as admin, then add its pubkey to the relay allowlist
python -m chaupal.signer create-club --name "Robotics Club" --admin <secretary-pubkey-hex>

# Add or remove members from the CLI (or via the "Clubs" panel in the web app)
python -m chaupal.signer add-member <club-pubkey-hex> <member-pubkey-hex> --role member
python -m chaupal.signer remove-member <club-pubkey-hex> <member-pubkey-hex>

# Start the signer HTTP API (port 8001) and NIP-46 relay listener
python -m chaupal.signer serve
```

In development, Vite proxies `/api/clubs` to `http://localhost:8001` with `changeOrigin: false`. In production behind a reverse proxy, route `/api/clubs/` to the signer while passing the original `Host` header and `X-Forwarded-Proto` so NIP-98 exact-URL verification succeeds.

If an existing club moves to a signer-managed key, a relay admin can hide the old key's profile (kind `0`).

## Contributing

Chaupal is part of MergeFest by IMG, IIT Roorkee. See [CONTRIBUTING.md](CONTRIBUTING.md) to get started.

## License

The `/feedback` page uses GPL-3.0 libraries (snarkjs and its dependencies). The rest of the app remains MIT-licensed.

## Relay authentication

Set `CHAUPAL_PUBLIC_URL` to the WebSocket URL browsers use, for example
`ws://localhost:8000` locally. Behind a proxy, use the public `wss://` URL
and point the web app's `VITE_RELAY_URL` at the same address. Without a
configured URL the relay refuses AUTH.

**Upgrade the backup before the primary** if you use `CHAUPAL_PUBLIC_URL`.
The primary sends an `AUTH` challenge first. Older backups expect `NEG-MSG`
and stop syncing with "expected NEG-MSG" when they receive the challenge.

Only kind 1 notes can carry the exact `["members-only", "1"]` marker.
The relay refuses unmarked replies, comments, quotes, reposts, likes and votes that
reference a known members-only note. A public reply arriving before its
parent stays public. Clients must mark sensitive replies themselves.

Members-only notes are excluded from backup sync. Restoring from that
backup loses these notes. A full SQLite copy still contains them.
