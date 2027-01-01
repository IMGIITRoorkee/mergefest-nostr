# Testing handle recovery

This is a test plan for the [proposal on #34](https://github.com/IMGIITRoorkee/mergefest-nostr/issues/34#issuecomment-8000254794).
The recovery flow and the 24-hour wait are still under review.

## Check the current relay

From `server/`, run the existing tests with a disposable database.

```sh
python -m pytest -q tests/test_http.py tests/test_relay.py::test_member_can_post tests/test_relay.py::test_non_member_cannot_post
```

The join test registers a handle with one key and gets
`409 {"error":"that handle is taken"}` when another key tries to join with
the same handle. A member can publish, but a non-member gets
`["OK", "<event id>", false, "restricted: only members can post here"]`.
Keep these checks passing when recovery is added.

## Record a move

Use two isolated Chrome profiles and a fresh, unseeded local relay. Generate test
keys for each run. Keep secrets, recovery downloads and signed requests
out of the recordings. Use a controlled clock in the test environment
and disclose any time jump in the recording.

1. In the first profile, register `@quizclub` with key A and save the
   separate recovery key offline. Publish "Quiz at noon" and keep its
   event ID. Keep the first profile open.
2. In the second profile, request the move to a fresh key B. Both B
   and the offline recovery key must sign the same one-time challenge.
   Check the destination fingerprint and deadline in the
   warning on the first profile. A should be unable to publish while
   the move is pending. B should be unable to finish early.
3. After the wait, confirm with B and save the replacement recovery key.
   Check that `GET /.well-known/nostr.json?name=quizclub` lists only B.
   Check the full directory too. The role and any existing institute
   account link should follow the handle. Repeat without institute login.
4. Publish "Quiz moved to 1 pm" with B. Show both posts under
   `@quizclub` in the feed and open the old post's shared link. Its
   original author, signature and event ID must be unchanged.

## Record a cancellation

Start again with fresh keys. After requesting the move, reopen the first
profile and cancel from the warning using A. Show that A can post again
and the directory still lists A. Advance past the original deadline,
then try to finish the cancelled request with B. It must fail.

## Check the failure cases

| Try | Expected result |
| --- | --- |
| Try to replace an enrolled recovery key with only A | The original recovery key stays registered. |
| Omit one proof, alter the handle, destination, action or relay, or reuse an expired challenge | No move starts. The current owner can still post. |
| Replay a signed request after cancellation | The cancelled move stays closed. Posting remains enabled for A. |
| Try to cancel with an unrelated key | The request stays pending. Only A can cancel it. |
| Submit two valid requests at once | Only one request becomes pending. Its destination and deadline stay fixed. |
| Restart the relay during the wait | The warning, posting pause and original deadline survive. |
| Let the request expire without confirmation | A can post again. B cannot finish the expired request. |
| Ban the source or register the destination elsewhere during the wait | Confirmation fails without transferring the handle or undoing the ban. |
| After the wait, cancel and confirm concurrently through different workers | Only one operation commits. The directory, role and account link agree on the owner. |
| Try to rejoin or publish with A after the move, or reuse the spent recovery key | The relay refuses each attempt. B remains the owner. |

For the backdating check, keep a third reader open across the move. After
confirmation, sign a new post with A using a timestamp earlier than
"Quiz at noon". Submit it to the primary and serve it from a second
local relay. The primary must reject it. In the reader, only the original
event ID accepted by the primary before the pause may keep the tick.
Check the following feed and shared links before and after a reload.
Repeat after backup sync and with the primary unreachable. An unknown
event must never gain a tick from its timestamp or a cached handle.

The relay can establish which events it accepted before the pause. If
someone stole A and posted before the pause, the signature alone cannot
tell the two writers apart. The same person could also cancel a move
while A is current. These cases need a separate dispute policy.
