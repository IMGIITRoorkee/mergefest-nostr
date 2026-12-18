# Scheduled posts

Issue #46: a club signs its 8 am quiz reminder the night before, closes the browser, and the
post appears at 8 am. The server never holds anyone's key.

## How it works

Chaupal is the relay, so there is nothing to forward a post to. Publishing a scheduled post
means saving it here, exactly as a post sent over the WebSocket is saved.

1. The browser signs a normal kind 1 post whose `created_at` is the time it should go out, and
   sends it to `POST /api/scheduled` with `publish_at` set to that time. The request is signed
   with NIP-98, and the signer must be the post's author and a member.
2. The relay checks the post (signature, id, size, kind 1) and keeps it in the
   `scheduled_events` table. Nothing else is written: it is not in `events`, not in the feed.
3. Every relay process runs a small scheduler (`chaupal/scheduler.py`) that wakes once a
   second and calls `Store.release_due(now)`.
4. `release_due` opens one transaction with `BEGIN IMMEDIATE`, then selects the posts that are
   due. For each one it deletes the row, rechecking in the `DELETE` that it is still due, and
   calls `Store.add_event` on the stored event. `add_event` joins the open transaction, so the
   post, its feed row and the removal from the schedule commit together.
5. Each process's feed reader sends new feed rows to its subscribers, as for any other post.
   The process that released the post wakes its reader at once. The others pick it up on their
   next poll of the feed.

The stored event is never changed or re-signed. What goes out is byte-for-byte what the author
signed, with the same id.

## Exactly once

- **Killed before the commit.** SQLite rolls the whole transaction back: the post is still in
  `scheduled_events` and not in `events` or the feed. The next pass, in this process after a
  restart or in any other process, releases it.
- **Killed after the commit.** The row is gone from `scheduled_events` and the post is in
  `events` and the feed. No pass can find it again, so it can't go out twice. Its feed row is
  already there for every process to send.
- **Two processes reach 8:00 together.** `BEGIN IMMEDIATE` takes the database's write lock
  before either looks. The second waits for the first to commit, then selects, and the row is
  already gone. The `DELETE ... WHERE` and its row count are a second check inside the
  transaction.

There are no leases, claim tokens or retry timers: a post is either waiting or published, and
the switch is one commit. Sending the same signed post again gives the same id, so
`POST /api/scheduled` with a post that is already waiting changes nothing and needs no
separate idempotency key. `add_event` also ignores an id it already has.

## Privacy before release

Until it goes out, only the author's own NIP-98-signed `GET /api/scheduled` can see the post.
It is not in `events`, so `REQ` can't find it, and it is not in the feed, so live
subscriptions don't get it. Another person's `DELETE /api/scheduled/<id>` answers 404, the same
as for an id that doesn't exist. Sending the post over the WebSocket early is refused, because
its `created_at` is more than 15 minutes ahead.

## Seeing, changing and cancelling

- `GET /api/scheduled` lists the author's waiting posts, soonest first.
- A signed post can't be edited. An edit signs a new post and sends it with
  `supersedes: <old id>`. The old row is deleted in the same transaction that saves the new
  one, so the old version never goes out. If the old one already went out, the edit fails with
  409 and nothing changes.
- `DELETE /api/scheduled/<id>` deletes the row under the same write lock. A cancel either
  commits before the release, so the post never goes out, or after it, and the author gets 409
  "this post has already been published". A cancel in the last second can't do both.

## Time

The relay uses the host clock, which must be kept right by NTP. It never releases a post
before its signed `created_at`: the API refuses a `publish_at` earlier than `created_at`, and
`release_due` checks both. If the relay was off at the scheduled time, it releases the post on
its first pass after starting.

## Membership

Only members can schedule. At release time, in the same transaction, the author must still be
a member. If they are not, the post is dropped and never goes out.

## Limits

- At most 30 days ahead (`CHAUPAL_SCHEDULED_MAX_HORIZON_SECONDS`).
- At most 50 waiting posts per author (`CHAUPAL_SCHEDULED_MAX_PENDING`).
- Only kind 1 posts.

Posts are not encrypted at rest. The key would sit on the same server as the database, so it
would not protect much.

## Tests

Everything uses a clock the test controls and no `sleep`.

- `tests/test_store.py`: privacy before release, the exact event in `events` and the feed,
  never before `created_at`, members only, a crash before the commit (rolled back and released
  on the next try), cancel against release, four connections racing, the pending limit, and
  edits.
- `tests/test_scheduler.py`: the scheduler and the HTTP API, including a live subscription
  receiving the post at its time.
- `tests/test_scheduler_multiprocess.py`: real processes killed just before and just after the
  commit, and four processes releasing the same post at once.
