# NIP-01 Conformance Suite

A standalone pytest suite that connects to any Nostr relay over WebSocket and checks NIP-01 compliance. Every test is linked to the exact line(s) of [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md) it verifies.

## Run against any relay

```sh
pip install -e ./conformance
pytest conformance --relay-url=ws://localhost:8000
```

### Options

| Flag | What it does |
| --- | --- |
| `--relay-url` | Relay WebSocket URL (`ws://...` or `wss://...`), or `RELAY_URL` env var |
| `--nsec` | Optional 64-char hex secret key or `nsec1...` for write tests |
| `--join-url` | Optional Chaupal join endpoint (`http://localhost:8000/api/join`) |
| `--require-writes` | Exit non-zero if the probe write or join fails instead of skipping |
| `--known-failures` | Optional JSON file of known failures to mark `strict=True` `xfail` |
| `--report` | Optional path to write a Markdown report |

### Write-restricted relays & skips

At the start of a run, the suite sends one valid signed `kind: 1` probe event:

- If accepted, all write-dependent tests run.
- If refused with a policy prefix (`restricted:`, `blocked:`, `pow:`, `rate-limited:`, `auth-required:`, `mute:`), write-dependent tests are skipped and the skip count + reasons appear in the report (unless `--require-writes` is passed, which fails the run).
- If a valid signed probe event is rejected with `invalid:` or `error:`, the suite fails immediately.

### Running against Chaupal locally (with CI's known-failures list)

```sh
pytest conformance \
  --relay-url=ws://127.0.0.1:8000 \
  --join-url=http://127.0.0.1:8000/api/join \
  --require-writes \
  --known-failures=conformance/chaupal_known_failures.json
```
