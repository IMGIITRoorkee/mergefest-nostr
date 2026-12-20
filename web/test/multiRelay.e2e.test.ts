// @vitest-environment node
//
// Runs against real copies of our relay on your own computer, never public relays. Start
// three (see "Several local relays" in CONTRIBUTING.md), then:
//
//   npm run test:relays
//
// Skipped in a normal `npm test`, which uses the fake relays in the other tests.

import { describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey, nip98, type Event } from "nostr-tools";
import { verifyEvent, type Relay } from "nostr-tools";
import { AbstractRelay } from "nostr-tools/abstract-relay";
import { publishToRelays } from "../src/lib/myRelays";
import { RelayPool } from "../src/lib/pool";
import { resultsFor } from "../src/lib/postStatus";
import { planOutbox, relayListTags } from "../src/lib/relayList";

// `npm run test:relays` uses ports 8000, 8001 and 8002. Set CHAUPAL_RELAYS to use others.
const LOCAL = "ws://localhost:8000,ws://localhost:8001,ws://localhost:8002";
// Vitest puts the environment variables on import.meta.env.
const env = import.meta.env as Record<string, string | undefined>;
const RELAYS = (env.CHAUPAL_RELAYS ?? (env.npm_lifecycle_event === "test:relays" ? LOCAL : ""))
  .split(",")
  .filter(Boolean);
// Nothing listens here, so it stands for a relay that is down.
const DEAD = "ws://localhost:8999/";

// Node's own WebSocket fires "error" again when nostr-tools closes a socket that failed to
// connect, which loops forever. Browsers don't, so this only matters here: close once.
class NodeWebSocket extends WebSocket {
  private closing = false;
  close(code?: number, reason?: string) {
    if (this.closing) return;
    this.closing = true;
    super.close(code, reason);
  }
}

// test/setup.ts clears localStorage after each test, and Node has none.
if (typeof localStorage === "undefined") {
  const data = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
    key: (i: number) => [...data.keys()][i] ?? null,
    get length() {
      return data.size;
    },
  };
}

/** Join a relay through its open signup (NIP-98), as the web app does. */
async function join(relayUrl: string, secretKey: Uint8Array) {
  const url = relayUrl.replace(/^ws/, "http").replace(/\/?$/, "/api/join");
  const sign = (e: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(e, secretKey);
  const token = await nip98.getToken(url, "POST", sign, true);
  const handle = "t-" + getPublicKey(secretKey).slice(0, 12);
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: token, "Content-Type": "application/json" },
    body: JSON.stringify({ handle }),
  });
  if (!response.ok) throw new Error(`join ${url}: ${response.status} ${await response.text()}`);
}

const sending = (result: { status: string }) => result.status === "sending";

function sign(secretKey: Uint8Array, kind: number, tags: string[][], content = ""): Event {
  return finalizeEvent(
    { kind, tags, content, created_at: Math.floor(Date.now() / 1000) },
    secretKey,
  );
}

describe.skipIf(RELAYS.length < 3)("several local relays", () => {
  const pool = new RelayPool({
    connectTimeoutMs: 3000,
    publishTimeoutMs: 3000,
    makeRelay: (url: string) =>
      new AbstractRelay(url, {
        verifyEvent,
        websocketImplementation: NodeWebSocket,
        enablePing: true,
      }) as unknown as Relay,
  });
  const [our, b, c] = RELAYS.map((url) => (url.endsWith("/") ? url : url + "/"));

  it("sends a post to every write relay, and a dead one doesn't block it", async () => {
    const me = generateSecretKey();
    for (const url of [our, b, c]) await join(url, me);

    const post = sign(me, 1, [], "Hello from three relays");
    await publishToRelays(pool, [our, b, c, DEAD], post);
    // That returned once the first relay took it; wait for the rest to answer too.
    for (let i = 0; i < 50 && Object.values(resultsFor(post.id)!).some(sending); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(resultsFor(post.id)).toEqual({
      [our]: { status: "accepted" },
      [b]: { status: "accepted" },
      [c]: { status: "accepted" },
      [DEAD]: { status: "offline" },
    });

    // A relay you're not a member of says no, and the others still take it.
    const stranger = generateSecretKey();
    await join(our, stranger);
    const other = sign(stranger, 1, [], "Only members of B can post on B");
    const results = await pool.publish([our, b], other);
    expect(results[our]).toEqual({ status: "accepted" });
    expect(results[b].status).toBe("refused");
    expect(results[b].message).toMatch(/only members/);
  });

  it("finds someone's posts on their own write relay", async () => {
    // Riya's relay list says she writes to C, and her post is only there.
    const riya = generateSecretKey();
    const riyaKey = getPublicKey(riya);
    await join(our, riya);
    await join(c, riya);
    const list = sign(riya, 10002, relayListTags([{ url: c, read: true, write: true }]));
    await pool.publish([our, c], list);
    const post = sign(riya, 1, [], "Only on relay C");
    expect((await pool.publish([c], post))[c].status).toBe("accepted");

    // Reading her relay list from our relay sends us to C, where the post is.
    const plan = planOutbox([{ pubkey: riyaKey, writeRelays: [c] }], our);
    expect([...plan.keys()]).toEqual([c]);
    const seen = await new Promise<Event[]>((resolve) => {
      const got: Event[] = [];
      const sub = pool.subscribe(c, [{ kinds: [1], authors: plan.get(c)! }], {
        onevent: (event) => got.push(event),
        oneose: () => {
          sub.close();
          resolve(got);
        },
      });
    });
    expect(seen.map((event) => event.content)).toEqual(["Only on relay C"]);

    // Our relay doesn't have it, which is why the outbox model matters.
    const onOurs = await new Promise<Event[]>((resolve) => {
      const got: Event[] = [];
      const sub = pool.subscribe(our, [{ kinds: [1], authors: [riyaKey] }], {
        onevent: (event) => got.push(event),
        oneose: () => {
          sub.close();
          resolve(got);
        },
      });
    });
    expect(onOurs).toEqual([]);
  });
});
