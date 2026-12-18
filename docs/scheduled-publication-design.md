# Scheduled post publication design proposal

**Status:** Implementation proposal and behavior notes. The outbound publisher and retry contract are now implemented locally; destination configuration and live integration remain deployment decisions.

## Context

The browser signs the final Nostr event and submits it to Chaupal's private
scheduled-post API. The server stores that event and `Scheduler.run_once()` later
calls `Relay.publish_scheduled(event)`. That method does not exist. Chaupal's
current `Relay.broadcast()` only sends events to clients connected to Chaupal; it
does not publish to an upstream relay. `VITE_RELAY_URL` configures the browser's
connection to Chaupal and is not an upstream destination.

Issue #46's design discussion says the worker should send the exact signed event
to a public Nostr relay and retry the same event after a crash. It does not choose
the destination. The implementation now uses an explicit upstream-relay setting
and `websockets` as an outbound Nostr client. A production destination still must
be selected by deployment configuration; no live relay has been tested.

## Recommendation

Use one explicitly configured upstream relay per Chaupal deployment, through
`CHAUPAL_UPSTREAM_RELAY_URL`, and a small asynchronous NIP-01 publisher built on
the `websockets` package. Add `websockets` as an explicit project dependency if
this approach is accepted; do not rely on Uvicorn's transitive dependency.

The setting should be required for enabling scheduled publication. If unset or
invalid, scheduled publication must fail with an explicit operational error and
remain retryable; it must not report success after only storing or locally
broadcasting the event. Validate that the URL uses `wss://` in production. Permit
`ws://` only for local development or an explicitly enabled test configuration.

This keeps the outbound behavior small and inspectable: connect, send one NIP-01
`EVENT` frame, and wait for the matching `OK`. It avoids introducing a second
application framework or a large client abstraction for one-way event delivery.

## Alternatives considered

| Option | Advantages | Tradeoffs |
| --- | --- | --- |
| `websockets` with a narrow NIP-01 publisher (recommended) | Async-native; explicit framing and `OK` handling; minimal API surface | Chaupal owns reconnect, correlation, timeout, and protocol tests |
| `websocket-client` | Mature synchronous WebSocket API | Blocking I/O inside the async scheduler requires a thread or executor; less suitable for the existing async worker |
| A full Nostr client library | May provide NIP helpers, relay pools, and broader protocol support | Extra dependency and behavior for a single configured relay; must audit retry, event mutation, and acknowledgement semantics |
| Browser publishes to multiple relays and reports completion | No server egress needed | Browser must remain open at publish time, defeating scheduled delivery |
| Store and broadcast only on Chaupal | Uses current local relay path | Does not fulfill the discussed upstream/public relay behavior; explicitly not acceptable as a substitute |

The repository's `nostr-tools` dependency is frontend-only and should not be
treated as a server publisher. The implementation uses `websockets` explicitly
as a server dependency and reads `CHAUPAL_UPSTREAM_RELAY_URL`; it has no default
destination. Production accepts only `wss://`; `ws://` is restricted to loopback
mock relays. Attempt timeout is configured by
`CHAUPAL_UPSTREAM_RELAY_TIMEOUT_SECONDS` (default 10). Publication also fails
closed unless the operator explicitly sets `CHAUPAL_CLOCK_SYNCHRONIZED=true`
after configuring and monitoring host UTC time with NTP/chrony. This is an
operator attestation, not an independent time oracle, and defaults to false.

## Event forwarding

At scheduling time, validate the signed event with the existing Nostr event
validation, membership, timestamp, size, and schedule-limit checks. Persist the
canonical original event JSON and its existing event ID. At publication time,
send `json.dumps(["EVENT", event], separators=(",", ":"))` using that stored
object. Do not re-sign, regenerate timestamps, normalize tags, edit content, or
otherwise alter the event. Before sending, verify that recomputing the Nostr
event ID still equals the stored ID; mismatch is a terminal integrity failure,
not a reason to repair or mutate the event.

No private key is needed by or sent to the server. The server only holds the
publicly publishable signed event, which is private in Chaupal's scheduled-post
table until its scheduled time.

## Relay response and state behavior

Each publication attempt uses a unique WebSocket connection. Send one
`["EVENT", event]` frame and wait for an `OK` frame whose event ID exactly matches
the stored event ID.

- **Positive `OK`:** Mark the scheduled item published when `OK` has
  `accepted: true` for that ID.
- **Explicit duplicate `OK`:** A matching event ID with `accepted: false` and a
  nonempty `duplicate:` reason is confirmation that the relay already knows the
  event. This narrow rule recovers a prior accepted attempt after local crash.
- **Negative `OK`:** Treat explicit validation, authorization, or policy rejection
  as terminal and mark rejected with a safe, bounded error category/message for
  the author's history. Do not retry an unchanged event forever when the relay
  has definitively rejected it.
- **Timeout, disconnect, malformed response, or mismatched ID:** The outcome is
  unknown. Do not mark published or rejected. Return the claim to retryable
  pending state after the lease expires (or release it immediately if the worker
  can prove no send occurred). Use a bounded per-attempt timeout and backoff so a
  slow relay cannot hold a worker indefinitely.
- **Missing or invalid configuration:** Reject new schedule requests with an
  explicit service-unavailable response. If configuration is removed while
  work is already queued, keep those items retryable and surface the failure in
  worker logs; never mark them published.
- **Crash recovery:** Existing scheduler leases recover abandoned `publishing`
  rows. On retry, send the exact same stored signed event, with the same event ID.
  If the relay accepted it before Chaupal crashed, Nostr event-ID deduplication
  makes the retry harmless; the relay may answer positively or with the explicit
  duplicate response described above. This is at-least-once network delivery with
  idempotent event identity, not a cross-system exactly-once transaction.

The current scheduler treats an explicit false result (a matching negative `OK`)
as terminal rejection. Network ambiguity raises a retryable result; the database
releases the claim and schedules a retry with exponential backoff (5 seconds,
doubling to a 900-second cap). Retry state survives restarts. Completion and retry
updates are claim-token checked, so an expired worker cannot overwrite a newer
worker's state.

## Retry policy

Implemented initial policy: a configurable 10-second connection/response
deadline per attempt; retry transient outcomes using exponential backoff starting
at 5 seconds and capped at 15 minutes. Attempt count and retry time are stored in
SQLite. Keep the event eligible until accepted or explicitly rejected. Alert on
repeated configuration/connection failures. Maintainers should confirm whether
the retry cap and a manual retry action meet operational needs.

Retry safety comes from reusing the complete signed event and ID, not from
creating a replacement event. Editing remains the existing cancel-and-create
operation and should not mutate an event already submitted to a relay.

## Integration testing

Tests must not publish to a production relay. Add a deterministic fake WebSocket
server for response cases: accepted, duplicate accepted, explicit rejection,
timeout, disconnect after receipt, wrong event ID, and restart after a relay
accepts but before Chaupal records completion. Assert that every retry sends
byte-equivalent event JSON and the same ID.

For an optional live integration test, require an explicit test-only relay URL
and an explicit opt-in flag; never default to a public endpoint. Use a dedicated
test signing key generated for the run, sign a harmless notice containing a
random test marker, publish it, record the configured URL, ID, raw `OK`, and
query result, then verify the returned event ID/signature. Do not use a member's
private key, production notice, or deployment secret. A maintainer must select
and confirm the non-production relay and its retention/deletion policy before
enabling this test. If unavailable, report that exact blocker rather than
counting it as passed.

## Security and operations

- Store `CHAUPAL_UPSTREAM_RELAY_URL` in deployment configuration, not source
  control. Avoid credentials in URL query strings; ordinary Nostr relays should
  not need them.
- Restrict production URLs to `wss://`. If arbitrary URL configuration is
  allowed, validate scheme/host and consider egress controls to reduce SSRF risk.
- Use short connection/read timeouts, message-size limits, and bounded error
  logging. Never log secret keys; avoid logging full event content because
  scheduled posts are private before release.
- The configured relay learns the event and author's public key at publication
  time. Chaupal already holds the scheduled signed event before publication;
  encryption at rest would not hide it from the running service and is a separate
  storage threat-model decision.
- Document that a successful upstream `OK` confirms acceptance by that relay,
  not global propagation or delivery to every Nostr client.
- Define operational health visibility for missing configuration, repeated
  connection failures, and a backlog of due scheduled events.

## Maintainer decisions requested

1. Approve a single configured upstream relay (`CHAUPAL_UPSTREAM_RELAY_URL`) as
   the target, or specify that Chaupal itself is the only intended publication
   destination.
2. Approve the narrow async `websockets` client over a full Nostr client library.
3. Confirm whether a definitive negative `OK` is terminal for all rejection
   classes, or whether selected relay errors should be retryable.
4. Approve the proposed timeout/backoff values and whether retry metadata belongs
   in the scheduled-post schema.
5. Select an explicitly non-production relay and retention policy before any
   live integration event is sent.
6. Confirm the scheduled-event private-storage threat model and whether at-rest
   encryption is in scope.

The implementation uses the recommended single configured upstream relay and
the narrow `websockets` client, while keeping the deployment fail-closed unless
the URL is valid and the operator sets `CHAUPAL_CLOCK_SYNCHRONIZED=true`. The
maintainer choices above remain open for review. No live relay result is claimed
by the local mocked-protocol tests. A non-production test relay still must be
selected before any live integration event is sent.

## Clock policy and schedule interval

Scheduling targets use UTC epoch seconds; the browser displays the user's local
timezone and converts the chosen instant to epoch seconds. The worker uses the
server's UTC wall clock, not a monotonic clock, because scheduled times are
absolute instants. The process cannot independently verify host clock accuracy.
Operators must keep NTP/chrony synchronized and monitor its health. The worker
fails closed unless `CHAUPAL_CLOCK_SYNCHRONIZED=true`; operators must unset it
when synchronization is lost. This attestation does not automatically detect
skew. An automated chrony health integration and maximum skew threshold remain
for maintainer agreement.

The scheduled event's signed `created_at` is validated against the normal
15-minute future allowance when queued. The publication target (`publish_at`) is
separate and may be in the future up to the configured 30-day horizon. The
scheduler will not intentionally publish before `publish_at`. Very short lead
times are currently accepted; whether to require a 15-minute minimum lead is a
product decision for maintainers.
# Delivery guarantee

Upstream delivery is **at least once**, with retries carrying the exact same
browser-signed event and event ID. Chaupal cannot atomically commit a transaction
with an independent relay: a process can lose its lease after the upstream accepted
the event but before Chaupal records completion. A matching upstream `OK` with an
explicit nonempty `duplicate:` reason is therefore treated as confirmation on retry.
Other negative `OK` responses remain rejections. The local event insert and feed row
are committed together and are idempotent, so one scheduled event produces at most
one local insertion and one feed row. This does not claim exactly-once delivery to
the upstream relay.
