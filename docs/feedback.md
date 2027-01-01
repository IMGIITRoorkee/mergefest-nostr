# Feedback boxes

Use a trusted build of the web client. The representative must check the
downloaded roster against independent records, including one account per
student, and distribute their public key outside the relay. A relay admin
cannot approve with a configured admin key. A dishonest representative,
compromised client, shared account or false roster can defeat these guarantees.

## Deployment

The ordinary relay runs without Node. To enable boxes, use the source checkout
with Node 24 on PATH and run these commands in web.

```sh
npm ci
node proofs.mjs
npm run build
```

Serve dist over HTTPS with SPA fallback for /feedback and /benchmark.
Forward /api to the relay. From server, [prepare the database](../server/README.md#upgrade-the-relay) before running
`uvicorn chaupal.app:create_app --factory --no-access-log`.
Disable proxy, CDN, tracing and body logs for the whole origin. For nginx
use `access_log off` at server scope, avoid forwarding client addresses and
disable request buffering to disk. Inspect error logs independently. For
optional Tor access serve this same trusted build and API through an onion
service, or use Tor Browser over HTTPS. Do not silently retry on another origin.

Opening the first box or checking a proof starts a local Node process over
stdin/stdout. Missing Node or an unavailable verifier blocks those operations.
Run pytest after installing the assets to exercise real proofs in CI.

## Data and checks

1. Enrollment stores a Nostr-signed public commitment per member. The browser
   keeps a password-encrypted NIP-49 backup. Keep it separate from login keys.
   A replacement references the previous registration. Restore the old backup
   for an existing box, even after replacing it. Without it that box is lost.
2. The organiser signs the question, deadline, ordered registration IDs and
   Semaphore root. Every enrolled current member is included regardless of role.
   These records are public. Each box keeps its original signed roster.
3. The standalone page requests unsigned previews without credentials. Selecting a box
   fetches and verifies its signed snapshot. Only sending an answer loads the
   proving files. The page keeps the selected roster in memory.
   Drafts are plaintext local storage.
   Avoid shared devices. Reload to retry with the same identity. A lost receipt
   may leave a draft even after success. The unique box/nullifier pair prevents
   double counting. The answer request contains only box, text and proof.
4. The proof binds SHA-256 of the exact UTF-8 answer to the signed event ID
   as scope. The database saves the answer and proof without a sender,
   arrival timestamp or IP. SQLite journals, backups and traffic timing can
   still reveal order. No claim of secure deletion is made.
5. The relay sees answers before closing. Every 30 seconds and on public reads,
   closed boxes below five are emptied. Otherwise answers are returned shuffled.
   The browser checks signatures, reconstructed root, proofs and unique
   nullifiers. Compare the organiser key and downloaded snapshot independently.
   A dishonest server can omit answers or show different views. People can
   notice both: see [Check that your answer was counted](#check-that-your-answer-was-counted).
6. An admin signs the box, nullifier and reason. Hiding clears the text but
   keeps its digest, proof and spent nullifier. Compare the moderator key with
   the published admin list. Copies already downloaded cannot be recalled.

## Check that your answer was counted

After a box closes, open it, type your backup password at the top and press
"Check that my answer was counted". Use the backup you had when the box opened.

Your backup makes one anonymous ID for each box, and your answer carries it.
Nobody can tell whose ID it is without your backup. The page works yours out
again and looks for it in the results, all in your browser. The relay isn't asked,
so it doesn't learn who is checking.

| The page says | What it means |
| --- | --- |
| Your answer is counted | It's in the results, and the words weren't changed. |
| A moderator hid its text | It's still counted, but nobody can read it. |
| Couldn't find an answer linked to this backup | You didn't answer, your answer never reached the relay, or the relay dropped it. The page can't tell which. |
| This backup wasn't enrolled when this box opened | Restore the one you had then. Your answer may still be there. |
| Fewer than five answers, so none were kept | This is on purpose, as a few answers are easy to link to people. |

Each closed box also has a **results code**. Two people who open the same box
should see the same code. If they don't, the relay showed them different
results, or changed them in between. Hiding an answer doesn't change the code.

What this can't do:

- It can't prove to anyone else that the relay dropped your answer. If several
  people can't find theirs, tell whoever opened the box.
- It can't see a missing answer for you. Each person has to check their own.
- The code can't say which results are right, only that they differ. Compare
  it in person or in another app, not through this relay.
- Someone with both your backup and its password can also see that you answered,
  and which answer is yours.

It works for boxes that closed before this was added, too.

## Measurement

Use /benchmark on a physical mid-range phone in a fresh tab and again on reload.
Record model, browser, tree and proof times, JS transfer and file sizes.
The synthetic 16,384-leaf tree excludes signed roster downloads and signature
checking. Depth 16 supports 65,536 leaves. Local 4.13.0 circuit files are
1,843,806 bytes WASM and 3,408,199 bytes zkey. Measure the full flow separately.
GET /api/feedback returns only IDs, questions and closed flags. Include the
selected /api/feedback/boxes/{id} transfer, signature checks, membership tree,
proof generation and submission in end-to-end measurements. The proving files are checked against pinned hashes
during setup and are not committed.

## Browser caching

Serve versioned /proofs/ URLs and hashed /assets/ files with
`Cache-Control: public, max-age=31536000, immutable`. Include the version
query in the cache key and bump it whenever replacing the circuit files.
Keep HTML and API responses outside this rule. For example, in nginx:

    location ~ ^/(proofs|assets)/ {
        add_header Cache-Control "public, max-age=31536000, immutable";
        try_files $uri =404;
    }

The client requests the public proving files with force-cache. On a normal
reload in the same tab, proofTransferBytes should drop to zero if both
files remain cached. Decoded sizes stay the same. Clearing site data,
eviction or a hard refresh may trigger a download.
