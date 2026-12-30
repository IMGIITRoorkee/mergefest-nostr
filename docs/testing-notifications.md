# Testing department notifications

Use a local relay, a disposable database and invented accounts. Make two
departments, A and B, and a student. Subscribe one test browser to A only.
Use a fake push service for automated checks and load tests. Reserve real
push delivery for the phone check.

## Enable Web Push

Push is off by default. Generate a P-256 key once on a trusted machine with
`python -c "import secrets; print(secrets.token_urlsafe(32))"`. Store that value
in the deployment's secret manager as `CHAUPAL_VAPID_KEYS`. Supply a contact
such as `mailto:admin@example.org` in `CHAUPAL_VAPID_CONTACT`. Use the same
settings in every worker. During planned rotation, put the new key first,
then a comma and the previous key. Keep the old key until browsers have
returned and renewed their subscriptions. Removing it stops delivery to
subscriptions still bound to it.

Build the web app with `npm run build` and serve `web/dist` over HTTPS.
Set `VITE_RELAY_URL` to the secure WebSocket address before building.
Serve `/sw.js` and `/push-sw.js` as revalidated JavaScript at the site root.
Proxy `/api` to the relay with the original scheme and Host intact.
Each worker limits registration attempts to 120 per client IP per minute.
Behind a proxy, configure the server to trust forwarded addresses only
from that proxy so readers keep separate limits.
The Vite development server does not install the worker. For desktop
testing on localhost, run the relay on port 8000 and use `npm run preview`
after building with the default relay URL.

Each relay worker competes for a file lock next to the shared database.
The holder records progress before sending up to 32 requests at once.
A crash can lose the current batch. Timeouts are never replayed because
the provider may already have accepted them. Only explicit retryable
responses get another attempt, up to three attempts within an hour.
The encrypted payload contains only the event ID. The provider can
still see the endpoint, sender, message size and timing. The relay can
associate a browser subscription with its selected departments.

## Record the phone check

1. Serve the production build over HTTPS. On iPhone, check that Chaupal
   shows Home Screen installation instructions in Safari. Add it and
   launch it from the Home Screen.
2. Start recording, enable alerts for A and grant permission. Close Chaupal.
3. From another device, publish a top-level kind 1 post as A with a unique
   phrase. Show the notification arriving while Chaupal is closed. Tap it
   and check that the opened post matches the phrase and author.
4. Close Chaupal again, restart the relay and resubmit the same signed event.
   Check that there is no second alert. A new post with the same text but
   a different event ID should still notify.

Record the phone model, OS and browser version. Keep keys, endpoints,
management tokens and unrelated lock-screen notifications out of the video.

## Check delivery with a fake service

Record send attempts, accepted pushes and displayed notifications separately.
A provider accepting a request does not prove the phone displayed it.

| Exercise | Expected result |
| --- | --- |
| Publish as B or the student, then reply as A | No push for any of the three. |
| Reconnect after composing a post offline as A | The first normal publish can notify even with an older timestamp. |
| Import an older post through backup sync | No alert for the import. |
| Fail the post lookup or return a bad signature or unexpected author | Show a neutral notification without an official label, author or post text. |
| Hide or expire a post after sending the alert | Tapping it does not reveal the unavailable post. |
| Return 404 or 410, then publish again | The expired subscription is gone and gets no further attempts. |
| Return 429 with a retry delay, then accept the retry | Check the delay against the fake clock and expect one alert. |
| Replace the browser subscription, then post again | Only the new endpoint receives the notice. |
| Turn alerts off while deliveries are pending | Remove the subscription, choices and pending deliveries. Confirm cleanup after reconnecting if offline. |

Run four relay processes against one database. Pause the sender halfway
through a batch and start another sender. Resume the first one. Check for
duplicate deliveries by event ID and subscription. Repeat with a crash after
the fake service accepts a request but before the sender records success.
Report missing alerts as well as repeats. Count display calls as well as
visible alerts so that replacing a notification cannot mask a duplicate.

## Measure posting while pushes are in flight

Run `python -m scripts.push_benchmark --delay 20` from `server/` with the
development dependencies installed. This starts a local relay per run.
Each subscription has its own browser key and authentication secret.
The sender resolves the provider hostname, signs the request and encrypts
the event ID. Only the outbound HTTP request is simulated, so DNS must
work but no push is sent to the provider.
The separate transport test decrypts a real encrypted payload in memory.
The benchmark aborts if any control post misses its acknowledgement or
if the loaded run finishes delivering before the controls complete.

Compare fresh runs with zero and 5,000 subscriptions to A. Keep the machine,
worker count, database contents apart from subscriptions, and input sequence
the same. Give the fake service a fixed response delay and report it.

1. Publish one notice as A. For the loaded run, wait for the first push
   attempt and keep the batch in flight during the measurement.
2. On a separate connection, send 200 distinct, pre-signed student posts.
   Raise `CHAUPAL_MAX_EVENTS_PER_MINUTE` to 1,000 for both runs so the
   default limit does not dominate the result.
3. Time each send until the matching `OK` using a monotonic clock. Report
   refused posts and timeouts separately. Check how many sends overlapped
   delivery. Repeat with a longer fake delay if the batch ended too soon.
4. Report the notice's own acknowledgement time, the median and p99 for
   student posts, and the time from notice acceptance to the last delivery.
   Repeat each run three times and report the results in milliseconds.

The existing `server/scripts/loadtest.py` measures when subscribers receive
an event. Use the publisher's acknowledgement for this comparison.
