import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type Event,
  type Relay,
} from "nostr-tools";
import { followsOf } from "../src/components/FollowingFeed";
import { FOLLOW_LIST_KIND, mergeFollowTags, publishFollowUpdate } from "../src/lib/followList";
import { RelayPool } from "../src/lib/pool";
import { FakeRelay } from "./fakeRelay";
const OUR = "ws://localhost:8000/";
const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);
const CHARLIE = "c".repeat(64);
describe("followList (NIP-02)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeRelay.all = [];
    localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("extracts valid unique 64-hex p tags in chronological order and ignores malformed entries", () => {
    const sk = generateSecretKey();
    const ev = finalizeEvent(
      {
        kind: FOLLOW_LIST_KIND,
        created_at: 1000,
        tags: [
          ["p", ALICE, "wss://alicerelay.example/", "alice"],
          ["p", "invalid-key"],
          ["p", "A".repeat(64)],
          ["p", "1234"],
          ["p", BOB],
          ["p", ALICE],
          ["e", CHARLIE],
        ],
        content: "",
      },
      sk,
    );
    expect(followsOf(ev)).toEqual([ALICE, BOB]);
    expect(followsOf(null)).toEqual([]);
  });
  it("appends new follows in chronological order and preserves existing relay/petname metadata", () => {
    const sk = generateSecretKey();
    const existing = finalizeEvent(
      {
        kind: FOLLOW_LIST_KIND,
        created_at: 1000,
        tags: [
          ["p", ALICE, "wss://alicerelay.example/", "alice"],
          ["p", BOB, "", "bob"],
        ],
        content: "",
      },
      sk,
    );
    const addedTags = mergeFollowTags(existing, CHARLIE, true);
    expect(addedTags).toEqual([
      ["p", ALICE, "wss://alicerelay.example/", "alice"],
      ["p", BOB, "", "bob"],
      ["p", CHARLIE],
    ]);
    const removedTags = mergeFollowTags(existing, BOB, false);
    expect(removedTags).toEqual([["p", ALICE, "wss://alicerelay.example/", "alice"]]);
  });
  it("refuses to overwrite the follow list when no relay responds and nothing is cached", async () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    vi.setSystemTime(new Date(1765000000 * 1000));
    const relay = new FakeRelay(OUR);
    relay.succeed();
    const pool = new RelayPool({ makeRelay: () => relay as unknown as Relay });
    pool.setMain(OUR, relay as unknown as Relay);
    const promise = publishFollowUpdate({
      pool,
      readUrls: [OUR],
      writeUrls: [OUR],
      pubkey: pk,
      secretKey: sk,
      localEvent: null,
      targetPubkey: ALICE,
      follow: true,
    });
    const caught = promise.catch((err) => err);
    await vi.advanceTimersByTimeAsync(1600);
    const err = await caught;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Could not reach any relay/i);
    expect(relay.published).toHaveLength(0);
  });
  it("serializes two overlapping Follow clicks in the same second without losing either follow", async () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    vi.setSystemTime(new Date(1765000000 * 1000));
    const relay = new FakeRelay(OUR);
    relay.succeed();
    const poolTab1 = new RelayPool({ makeRelay: () => relay as unknown as Relay });
    const poolTab2 = new RelayPool({ makeRelay: () => relay as unknown as Relay });
    poolTab1.setMain(OUR, relay as unknown as Relay);
    poolTab2.setMain(OUR, relay as unknown as Relay);
    const tab1Promise = publishFollowUpdate({
      pool: poolTab1,
      readUrls: [OUR],
      writeUrls: [OUR],
      pubkey: pk,
      secretKey: sk,
      localEvent: null,
      targetPubkey: ALICE,
      follow: true,
    });
    const tab2Promise = publishFollowUpdate({
      pool: poolTab2,
      readUrls: [OUR],
      writeUrls: [OUR],
      pubkey: pk,
      secretKey: sk,
      localEvent: null,
      targetPubkey: BOB,
      follow: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    const tab1Sub = relay.subscriptions.find(
      (s) => !s.closed && s.filters.some((f) => f.kinds?.includes(3)),
    );
    expect(tab1Sub).toBeDefined();
    tab1Sub!.oneose();
    const firstList: Event = await tab1Promise;
    expect(followsOf(firstList)).toEqual([ALICE]);
    await vi.advanceTimersByTimeAsync(0);
    const tab2Sub = relay.subscriptions.find(
      (s) => !s.closed && s.filters.some((f) => f.kinds?.includes(3)),
    );
    expect(tab2Sub).toBeDefined();
    tab2Sub!.onevent(firstList);
    tab2Sub!.oneose();
    const secondList: Event = await tab2Promise;
    expect(followsOf(secondList)).toEqual([ALICE, BOB]);
    expect(secondList.created_at).toBe(firstList.created_at + 1);
  });
  it("does not count EOSE from a relay that failed to connect even when a write relay is up", async () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const writeUrl = "wss://write.example/";
    const writeRelay = new FakeRelay(writeUrl);
    writeRelay.succeed();
    const pool = new RelayPool({
      makeRelay: (url) => {
        if (url === writeUrl) return writeRelay as unknown as Relay;
        throw new Error("connection refused");
      },
    });
    // Our relay is down (mainRelay = null -> pool.connect(OUR) rejects, and pool.subscribe calls oneose).
    pool.setMain(OUR, null);

    await expect(
      publishFollowUpdate({
        pool,
        readUrls: [OUR],
        writeUrls: [OUR, writeUrl],
        pubkey: pk,
        secretKey: sk,
        localEvent: null,
        targetPubkey: ALICE,
        follow: true,
      }),
    ).rejects.toThrow(/Could not reach any relay/i);

    expect(writeRelay.published).toHaveLength(0);
  });
});
