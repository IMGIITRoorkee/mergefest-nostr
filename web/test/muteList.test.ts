import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type Event,
  type Relay,
} from "nostr-tools";
import {
  changeMuteTags,
  MUTE_LIST_KIND,
  parseMuteList,
  publishMuteChange,
  useMuteList,
  type MuteChange,
} from "../src/lib/muteList";
import { RelayPool } from "../src/lib/pool";
import { FakeRelay } from "./fakeRelay";

const OUR = "ws://localhost:8000/";
const RIYA = "a".repeat(64);
const KABIR = "b".repeat(64);
const ME = "c".repeat(64);

/** A relay that keeps the newest list it's sent and answers subscriptions with it. */
class ListRelay extends FakeRelay {
  stored: Event | null = null;
  override publish(event: Event) {
    const sent = super.publish(event);
    if (this.answer === "accept") this.stored = event;
    return sent;
  }
  override subscribe(...args: Parameters<FakeRelay["subscribe"]>) {
    const sub = super.subscribe(...args);
    const [filters, handlers] = args;
    queueMicrotask(() => {
      if (this.stored && filters[0].kinds?.includes(this.stored.kind))
        handlers.onevent(this.stored);
      handlers.oneose();
    });
    return sub;
  }
}

function connected(relay = new ListRelay(OUR)) {
  relay.connected = true;
  const pool = new RelayPool();
  pool.setMain(OUR, relay as unknown as Relay);
  return { relay, pool };
}

const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
const person = (value: string, mute = true): MuteChange => ({ type: "p", value, mute });
const word = (value: string, mute = true): MuteChange => ({ type: "word", value, mute });

beforeEach(() => {
  vi.useFakeTimers();
  FakeRelay.all = [];
  localStorage.clear();
});
afterEach(() => vi.useRealTimers());

describe("mute list tags (NIP-51)", () => {
  const list = (tags: string[][], pubkey = ME): Event => ({
    id: "0".repeat(64),
    pubkey,
    created_at: 1000,
    kind: MUTE_LIST_KIND,
    tags,
    content: "",
    sig: "",
  });

  it("reads people and words once each, leaving out bad ones and yourself", () => {
    const event = list([
      ["p", RIYA, "wss://relay.example"],
      ["p", RIYA],
      ["p", "not a key"],
      ["p", ME],
      ["word", "Quiz"],
      ["word", "quiz"],
      ["word", " "],
      ["word"],
      ["t", "spam"],
    ]);
    expect(parseMuteList(event)).toEqual({ people: [RIYA], words: ["quiz"] });
    expect(parseMuteList(null)).toEqual({ people: [], words: [] });
  });

  it("keeps every tag it doesn't understand, in order", () => {
    const tags = [
      ["t", "spam"],
      ["p", RIYA, "wss://relay.example", "riya"],
      ["e", "d".repeat(64)],
      ["p", "not a key"],
      ["word", "Quiz"],
      ["new-thing", "1", "2"],
    ];
    const added = changeMuteTags(list(tags), person(KABIR), ME);
    expect(added).toEqual([...tags, ["p", KABIR]]);
    const removed = changeMuteTags(list(added), word("quiz", false), ME);
    expect(removed).toEqual([...tags.filter(([name]) => name !== "word"), ["p", KABIR]]);
    expect(changeMuteTags(list(tags), person(RIYA), ME)).toEqual(tags);
  });

  it("won't mute yourself or an empty word", () => {
    expect(() => changeMuteTags(null, person(ME), ME)).toThrow("You can't mute yourself.");
    expect(() => changeMuteTags(null, word("  "), ME)).toThrow("Type a word to mute.");
  });
});

describe("saving and loading the mute list", () => {
  function setup() {
    const secretKey = generateSecretKey();
    const pubkey = getPublicKey(secretKey);
    const publish = (pool: RelayPool, change: MuteChange) =>
      publishMuteChange({
        pool,
        readUrls: [OUR],
        writeUrls: [OUR],
        pubkey,
        secretKey,
        localEvent: null,
        change,
      });
    return { secretKey, pubkey, publish };
  }

  it("loads on another device what was published on this one", async () => {
    const { secretKey, pubkey } = setup();
    const here = connected();
    const first = renderHook(() => useMuteList(here.pool, OUR, [OUR], [OUR], pubkey));
    await flush();
    await act(() => first.result.current.changeMute(person(RIYA), secretKey));
    await act(() => first.result.current.changeMute(word("परीक्षा"), secretKey));
    await act(() => first.result.current.changeMute(word("Quiz"), secretKey));
    expect(here.relay.stored).toMatchObject({
      kind: 10000,
      tags: [
        ["p", RIYA],
        ["word", "परीक्षा"],
        ["word", "quiz"],
      ],
    });
    first.unmount();

    localStorage.clear();
    const there = connected(here.relay);
    const second = renderHook(() => useMuteList(there.pool, OUR, [OUR], [OUR], pubkey));
    expect(second.result.current.mutes.people).toEqual([]);
    await flush();
    expect(second.result.current.loaded).toBe(true);
    expect(second.result.current.mutes).toMatchObject({
      people: [RIYA],
      words: ["परीक्षा", "quiz"],
    });

    await act(() => second.result.current.changeMute(person(RIYA, false), secretKey));
    expect(second.result.current.mutes.people).toEqual([]);
    expect(here.relay.stored?.tags).toEqual([
      ["word", "परीक्षा"],
      ["word", "quiz"],
    ]);
  });

  it("builds on another app's newer list, keeping its tags and private mutes", async () => {
    const { secretKey, publish } = setup();
    const { relay, pool } = connected();
    const later = Math.floor(Date.now() / 1000) + 100;
    relay.stored = finalizeEvent(
      {
        kind: MUTE_LIST_KIND,
        created_at: later,
        tags: [
          ["t", "spam"],
          ["p", KABIR],
        ],
        content: "encrypted elsewhere",
      },
      secretKey,
    );
    const signed = await publish(pool, person(RIYA));
    expect(signed.created_at).toBe(later + 1);
    expect(signed.content).toBe("encrypted elsewhere");
    expect(signed.tags).toEqual([
      ["t", "spam"],
      ["p", KABIR],
      ["p", RIYA],
    ]);
  });

  it("keeps both of two changes made at once", async () => {
    const { publish } = setup();
    const { relay, pool } = connected();
    await Promise.all([publish(pool, person(RIYA)), publish(pool, word("quiz"))]);
    expect(relay.stored?.tags).toEqual([
      ["p", RIYA],
      ["word", "quiz"],
    ]);
  });

  it("publishes nothing when no relay can be reached and there's no saved list", async () => {
    const { publish } = setup();
    const { relay, pool } = connected();
    relay.connected = false;
    await expect(publish(pool, person(RIYA))).rejects.toThrow("Could not reach any relay");
    expect(relay.published).toEqual([]);
  });

  it("still hides posts while offline, and changes nothing if saving fails", async () => {
    const { secretKey, pubkey, publish } = setup();
    const { relay, pool } = connected();
    await publish(pool, person(RIYA));
    relay.connected = false;
    const { result } = renderHook(() => useMuteList(pool, OUR, [OUR], [OUR], pubkey));
    expect(result.current.mutes.people).toEqual([RIYA]);
    await flush();
    await act(() => expect(result.current.changeMute(person(KABIR), secretKey)).rejects.toThrow());
    expect(result.current.mutes.people).toEqual([RIYA]);
  });

  it("picks up a change from another tab", async () => {
    const { secretKey, pubkey } = setup();
    const { pool } = connected();
    const { result } = renderHook(() => useMuteList(pool, OUR, [OUR], [OUR], pubkey));
    await flush();
    const event = finalizeEvent(
      { kind: MUTE_LIST_KIND, created_at: 1000, tags: [["word", "quiz"]], content: "" },
      secretKey,
    );
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: `chaupal:mute-list:${pubkey}`,
          newValue: JSON.stringify(event),
        }),
      );
    });
    expect(result.current.mutes.words).toEqual(["quiz"]);
  });
});
