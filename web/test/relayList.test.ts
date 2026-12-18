import { describe, expect, it } from "vitest";
import type { Event } from "nostr-tools";
import {
  newer,
  normalizeRelayUrl,
  parseRelayList,
  relayUrlProblem,
  planOutbox,
  readRelays,
  relayListTags,
  withOurRelay,
  writeRelays,
} from "../src/lib/relayList";

const OUR = "ws://localhost:8000/";
const B = "ws://localhost:8001/";
const C = "ws://localhost:8002/";

function list(tags: string[][], created_at = 100, id = "a"): Event {
  return { id, pubkey: "p".repeat(64), created_at, kind: 10002, tags, content: "", sig: "" };
}

describe("relay lists", () => {
  it("spells the same relay the same way and refuses what isn't a relay", () => {
    expect(normalizeRelayUrl("WS://Localhost:8001")).toBe(B);
    expect(normalizeRelayUrl(" ws://localhost:8001/ ")).toBe(B);
    expect(normalizeRelayUrl("https://example.com")).toBeNull();
    expect(normalizeRelayUrl("localhost:8001")).toBeNull();
    expect(normalizeRelayUrl("ws://")).toBeNull();
  });

  it("allows ws:// only for relays on this computer", () => {
    expect(relayUrlProblem("wss://relay.example.com")).toBeNull();
    expect(relayUrlProblem("ws://localhost:8001")).toBeNull();
    expect(relayUrlProblem("ws://127.0.0.1:8001")).toBeNull();
    expect(relayUrlProblem("ws://[::1]:8001")).toBeNull();
    expect(relayUrlProblem("ws://192.168.1.5:8001")).toMatch(/Browsers block ws:\/\//);
    expect(relayUrlProblem("ws://relay.example.com")).toMatch(/Use wss:\/\//);
    expect(relayUrlProblem("http://relay.example.com")).toMatch(/starts with wss:\/\//);
  });

  it("reads markers, skips junk and merges repeats", () => {
    const entries = parseRelayList(
      list([
        ["r", "ws://localhost:8001", "write"],
        ["r", "ws://localhost:8001/", "read"],
        ["r", "ws://localhost:8002", "read"],
        ["r", "not a relay"],
        ["r", "ws://localhost:8003", "nonsense"],
        ["p", "ws://localhost:8004"],
        ["r", "ws://relay.example.com"],
        ["r", OUR],
      ]),
    );
    expect(entries).toEqual([
      { url: B, read: true, write: true },
      { url: C, read: true, write: false },
      { url: OUR, read: true, write: true },
    ]);
    expect(writeRelays(entries)).toEqual([B, OUR]);
    expect(readRelays(entries)).toEqual([B, C, OUR]);
  });

  it("writes tags that read back the same", () => {
    const entries = [
      { url: OUR, read: true, write: true },
      { url: B, read: false, write: true },
      { url: C, read: true, write: false },
    ];
    const tags = relayListTags(entries);
    expect(tags).toEqual([
      ["r", OUR],
      ["r", B, "write"],
      ["r", C, "read"],
    ]);
    expect(parseRelayList(list(tags))).toEqual(entries);
  });

  it("always keeps our relay, first, for reading and writing", () => {
    expect(withOurRelay([], "ws://localhost:8000")).toEqual([
      { url: OUR, read: true, write: true },
    ]);
    expect(
      withOurRelay(
        [
          { url: B, read: true, write: true },
          { url: OUR, read: true, write: false },
        ],
        "ws://localhost:8000",
      ),
    ).toEqual([
      { url: OUR, read: true, write: true },
      { url: B, read: true, write: true },
    ]);
  });

  it("keeps the newest list, and the lower id on a tie", () => {
    const old = list([], 100, "b");
    const fresh = list([], 200, "c");
    const tie = list([], 200, "a");
    expect(newer(old, fresh)).toBe(fresh);
    expect(newer(fresh, old)).toBe(fresh);
    expect(newer(fresh, tie)).toBe(tie);
    expect(newer(null, old)).toBe(old);
  });
});

describe("planOutbox", () => {
  const key = (n: number) => String(n).repeat(64).slice(0, 64);

  it("asks each relay once for everyone who writes there", () => {
    const plan = planOutbox(
      [
        { pubkey: key(1), writeRelays: [B] },
        { pubkey: key(2), writeRelays: [B] },
        { pubkey: key(3), writeRelays: [OUR, C] },
      ],
      OUR,
    );
    expect(plan).toEqual(
      new Map([
        [OUR, [key(3)]],
        [B, [key(1), key(2)]],
        [C, [key(3)]],
      ]),
    );
  });

  it("reads people with no relay list from our relay", () => {
    expect(planOutbox([{ pubkey: key(1), writeRelays: [] }], OUR)).toEqual(
      new Map([[OUR, [key(1)]]]),
    );
  });

  it("uses at most two relays a person and a few relays in all", () => {
    const relays = Array.from({ length: 20 }, (_, i) => `ws://localhost:${9000 + i}/`);
    const plan = planOutbox(
      [
        { pubkey: key(1), writeRelays: relays.slice(0, 5) },
        ...relays.map((url, i) => ({ pubkey: `${i}`.padStart(64, "f"), writeRelays: [url] })),
      ],
      OUR,
      { perPerson: 2, maxRelays: 8 },
    );
    expect(plan.size).toBeLessThanOrEqual(9);
    const timesAsked = [...plan.values()].filter((authors) => authors.includes(key(1))).length;
    expect(timesAsked).toBe(2);
    // Whoever didn't fit is still read from our relay.
    const everyone = new Set([...plan.values()].flat());
    expect(everyone.size).toBe(21);
  });
});
