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
uvicorn chaupal.app:create_app --factory --workers 4
```

They behave like one relay: a post sent to any of them reaches subscribers on all of them, hiding a post updates feeds on all of them, and you can restart them one at a time. `python scripts/multiprocess_demo.py` (in `server/`) shows this by killing one in the middle of a burst of posts.

From `server/`, run `python -m chaupal.backup snapshot.db` to save a verified copy while the relay is running. See [backing up and restoring the relay](server/README.md) before replacing a database.

## Security headers when hosting the built web app

The built `web/dist/index.html` includes a `<meta http-equiv="Content-Security-Policy">` policy that restricts scripts to `'self'` and `'wasm-unsafe-eval'` (for WebAssembly feedback proofs) while allowing `https:` profile images, `ws:`/`wss:` relays, and service workers.

Browsers ignore certain directives inside a `<meta>` policy, so whoever hosts the static web app **must** send these real HTTP response headers:

- **`frame-ancestors 'none'`** (via an HTTP `Content-Security-Policy` header) and **`X-Frame-Options: DENY`**: `<meta>` CSP policies cannot enforce `frame-ancestors`, so the host must send this header to prevent clickjacking.
- **`X-Content-Type-Options: nosniff`**: Prevents browsers from MIME-sniffing static files (the Python relay already sends this on `/api`, `.ics`, and `/.well-known/nostr.json`).
- **`Referrer-Policy: strict-origin-when-cross-origin`**: Avoids leaking full paths or query strings to external profile-image servers or NIP-65 relays.
- **`Strict-Transport-Security: max-age=31536000; includeSubDomains`** (when served over HTTPS): Forces HTTPS so secret-key operations and relay connections cannot be downgraded.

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

## Contributing

Chaupal is part of MergeFest by IMG, IIT Roorkee. See [CONTRIBUTING.md](CONTRIBUTING.md) to get started.

## License

The `/feedback` page uses GPL-3.0 libraries (snarkjs and its dependencies). The rest of the app remains MIT-licensed.


