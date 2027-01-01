import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Event, Relay } from "nostr-tools";
import { checkClock } from "../src/lib/clock";
import { publishToRelays } from "../src/lib/myRelays";
import { RelayPool, retryDelay } from "../src/lib/pool";
import { resetPostStatus, resultsFor } from "../src/lib/postStatus";
import { FakeRelay } from "./fakeRelay";

const OUR = "ws://localhost:8000/";
const B = "ws://localhost:8001/";
const C = "ws://localhost:8002/";

function post(content: string, created_at = 1000): Event {
  return { id: content, pubkey: "a".repeat(64), created_at, kind: 1, tags: [], content, sig: "" };
}

const at = (url: string) => FakeRelay.all.filter((relay) => relay.url === url);
const flush = () => vi.advanceTimersByTimeAsync(0);

/** A pool with our relay connected, and fake relays for the rest. */
function setup() {
  const pool = new RelayPool({
    makeRelay: (url) => new FakeRelay(url) as unknown as Relay,
    publishTimeoutMs: 8000,
    idleMs: 60_000,
  });
  const our = new FakeRelay(OUR);
  our.succeed();
  pool.setMain(OUR, our as unknown as Relay);
  return { pool, our };
}

describe("RelayPool", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeRelay.all = [];
    resetPostStatus();
  });
  afterEach(() => vi.useRealTimers());

  it("opens one socket per relay, however many things use it, and none for our relay", async () => {
    const { pool } = setup();
    const subs = [1, 2, 3].map((n) =>
      pool.subscribe(B, [{ kinds: [1], authors: [String(n).repeat(64)] }], { onevent() {} }),
    );
    pool.subscribe(OUR, [{ kinds: [1] }], { onevent() {} });
    await flush();
    expect(at(B)).toHaveLength(1);
    expect(at(OUR)).toHaveLength(1); // only the one useRelay made
    at(B)[0].succeed();
    await flush();
    expect(at(B)[0].subscriptions).toHaveLength(3);

    // Closed a minute after the last user goes.
    subs.forEach((sub) => sub.close());
    await vi.advanceTimersByTimeAsync(59_999);
    expect(at(B)[0].closedByUs).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(at(B)[0].closedByUs).toBe(true);
  });

  it("sends a post everywhere, and a dead or slow relay doesn't hold it up", async () => {
    const { pool, our } = setup();
    const sent = publishToRelays(pool, [OUR, B, C], post("Quiz on Friday"));
    await flush();
    at(B)[0].answer = { refuse: "restricted: only members can post here" };
    at(B)[0].succeed();
    at(C)[0].answer = "hang";
    at(C)[0].succeed();

    // Our relay took it, so posting is done, while C still hasn't answered.
    await sent;
    await flush();
    expect(our.published.map((e) => e.content)).toEqual(["Quiz on Friday"]);
    expect(resultsFor("Quiz on Friday")).toEqual({
      [OUR]: { status: "accepted" },
      [B]: { status: "refused", message: "restricted: only members can post here" },
      [C]: { status: "sending" },
    });

    await vi.advanceTimersByTimeAsync(8000);
    expect(resultsFor("Quiz on Friday")?.[C]).toEqual({ status: "timeout" });
  });

  it("posts while our relay is down, if another write relay is up", async () => {
    const { pool, our } = setup();
    our.drop();
    const sent = publishToRelays(pool, [OUR, B], post("Mess menu"));
    await flush();
    at(B)[0].succeed();
    await sent;
    expect(at(B)[0].published).toHaveLength(1);
    expect(resultsFor("Mess menu")).toEqual({
      [OUR]: { status: "offline" },
      [B]: { status: "accepted" },
    });
  });

  it("fails only when no relay takes it, and says why", async () => {
    const { pool, our } = setup();
    our.answer = { refuse: "invalid: bad signature" };
    const sent = publishToRelays(pool, [OUR, B], post("Hello"));
    const failed = expect(sent).rejects.toThrow(/invalid: bad signature.*offline/);
    await flush();
    at(B)[0].fail();
    await flush();
    await failed;
  });

  it("waits before trying a failed relay again, and a retry sends the same event", async () => {
    const { pool } = setup();
    const event = post("Retry me");
    const first = pool.publish([B], event);
    await flush();
    at(B)[0].fail();
    expect(await first).toEqual({ [B]: { status: "offline" } });

    // Within the first second, B isn't tried at all.
    expect(await pool.publish([B], event)).toEqual({ [B]: { status: "offline" } });
    expect(at(B)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1000);
    const again = pool.publish([B], event);
    await flush();
    at(B)[1].succeed();
    expect(await again).toEqual({ [B]: { status: "accepted" } });
    expect(at(B)[1].published[0].id).toBe("Retry me");
  });

  it("subscribes again after a drop, asking only for what's new", async () => {
    const { pool } = setup();
    const seen: string[] = [];
    let eose = 0;
    pool.subscribe(B, [{ kinds: [1], authors: ["a".repeat(64)] }], {
      onevent: (event) => seen.push(event.content),
      oneose: () => (eose += 1),
    });
    await flush();
    at(B)[0].succeed();
    await flush();
    at(B)[0].subscriptions[0].onevent(post("First", 5000));
    at(B)[0].subscriptions[0].oneose();
    at(B)[0].drop();

    await vi.advanceTimersByTimeAsync(1000);
    at(B)[1].succeed();
    await flush();
    expect(at(B)[1].subscriptions[0].filters[0].since).toBe(5000 - 60);
    expect(seen).toEqual(["First"]);
    expect(eose).toBe(1);
  });

  it("doesn't skip posts after one dated ahead, when the computer's clock is fast", async () => {
    vi.setSystemTime(6200 * 1000);
    vi.stubGlobal("fetch", async () =>
      Response.json({}, { headers: { Date: new Date(5000 * 1000).toUTCString() } }),
    );
    await checkClock(OUR);
    vi.unstubAllGlobals();

    const { pool } = setup();
    pool.subscribe(B, [{ kinds: [1] }], { onevent() {} });
    await flush();
    at(B)[0].succeed();
    await flush();
    at(B)[0].subscriptions[0].onevent(post("Ten minutes ahead", 5600));
    at(B)[0].drop();
    await vi.advanceTimersByTimeAsync(1000);
    at(B)[1].succeed();
    await flush();
    expect(at(B)[1].subscriptions[0].filters[0].since).toBe(5000 - 60);
  });

  it("lets a feed stop loading when a relay can't be reached", async () => {
    const { pool } = setup();
    let eose = 0;
    pool.subscribe(C, [{ kinds: [1] }], { onevent() {}, oneose: () => (eose += 1) });
    await flush();
    at(C)[0].fail();
    await flush();
    expect(eose).toBe(1);
  });

  it("adds random jitter to retry delays across exponential steps", () => {
    const failures = Array.of(0, 1, 2, 3, 4, 5, 6);
    const bases = Array.of(1000, 2000, 4000, 8000, 16000, 30000, 30000);
    for (let i = 0; i < failures.length; i += 1) {
      expect(retryDelay(failures[i], () => 0)).toBe(bases[i] * 0.5);
      expect(retryDelay(failures[i], () => 0.5)).toBe(bases[i] * 0.75);
      expect(retryDelay(failures[i], () => 1)).toBe(bases[i]);
    }
  });

  it("uses jittered reconnect timing in RelayPool when a relay drops", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const { pool } = setup();
      pool.subscribe(B, [{ kinds: [1] }], { onevent() {} });
      await flush();
      at(B)[0].succeed();
      await flush();
      at(B)[0].drop();

      // With random() === 0, equal jitter schedules the retry at 500 ms instead of 1000 ms.
      await vi.advanceTimersByTimeAsync(499);
      expect(at(B)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(at(B)).toHaveLength(2);
    } finally {
      random.mockRestore();
    }
  });
});
