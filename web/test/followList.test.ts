import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from "nostr-tools";
import {
  FOLLOW_LIST_KIND,
  followListTags,
  followsOf,
  mergeFollowList,
  mergeFollowTags,
  publishFollowUpdate,
} from "../src/lib/followList";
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

  it("builds tags, appends new follows in chronological order, and preserves existing relay/petname metadata", () => {
    expect(followListTags([ALICE, ALICE, "bad", BOB])).toEqual([
      ["p", ALICE],
      ["p", BOB],
    ]);
    expect(mergeFollowList([ALICE], BOB, true)).toEqual([ALICE, BOB]);
    expect(mergeFollowList([ALICE, BOB], ALICE, true)).toEqual([ALICE, BOB]);
    expect(mergeFollowList([ALICE, BOB], ALICE, false)).toEqual([BOB]);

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

  it("merges concurrent follows across two tabs within the same second without losing either follow", async () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    vi.setSystemTime(new Date(1765000000 * 1000));

    const relay = new FakeRelay(OUR);
    relay.succeed();

    const poolTab1 = new RelayPool({ makeRelay: () => relay as unknown as never });
    const poolTab2 = new RelayPool({ makeRelay: () => relay as unknown as never });
    poolTab1.setMain(OUR, relay as unknown as never);
    poolTab2.setMain(OUR, relay as unknown as never);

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
    await vi.advanceTimersByTimeAsync(1600);
    const firstList: Event = await tab1Promise;
    expect(followsOf(firstList)).toEqual([ALICE]);

    // Same wall-clock second in Tab 2, which still had localEvent = null:
    // the relay sends its stored newest kind 3 event (firstList) + EOSE, and Tab 2 merges BOB after ALICE.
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
    const openSub = relay.subscriptions.find(
      (s) => !s.closed && s.filters.some((f) => f.kinds?.includes(3)),
    );
    expect(openSub).toBeDefined();
    openSub!.onevent(firstList);
    openSub!.oneose();
    const secondList: Event = await tab2Promise;
    expect(followsOf(secondList)).toEqual([ALICE, BOB]);
    expect(secondList.created_at).toBe(firstList.created_at + 1);
  });
});
