import { describe, expect, it } from "vitest";
import type { Event, Filter, Relay } from "nostr-tools";
import {
  groupMatches,
  hasSearchableWords,
  normalizeForwardedText,
  verifyClaim,
} from "../src/lib/verify";

const makeEvent = (id: string, content: string, pubkey = "a".repeat(64)): Event => ({
  id,
  pubkey,
  created_at: 1765000000,
  kind: 1,
  tags: [],
  content,
  sig: "0".repeat(128),
});

describe("normalizeForwardedText", () => {
  it("strips forwarding prefixes and extra whitespace", () => {
    expect(normalizeForwardedText("  Fwd:  FW:   Mid-sem   postponed  ")).toBe("Mid-sem postponed");
  });
});

describe("hasSearchableWords", () => {
  it("accepts Hindi and rejects text with nothing to search for", () => {
    expect(hasSearchableWords("मिड-सेम परीक्षा सोमवार को रद्द")).toBe(true);
    for (const text of ["", "   ??? ... 🔥 ", "the and of", "Fwd:"]) {
      expect(hasSearchableWords(text)).toBe(false);
    }
  });
});

describe("groupMatches", () => {
  const denial = makeEvent("3".repeat(64), "The mid-sem schedule is unchanged.", "c".repeat(64));
  const fake = "Maths mid-sem postponed to Monday. Official.";

  it("keeps related posts next to exact copies and lists every copy", async () => {
    const repostA = makeEvent("1".repeat(64), fake, "a".repeat(64));
    const repostB = makeEvent("2".repeat(64), `fwd:  ${fake.toUpperCase()}`, "b".repeat(64));

    const result = await groupMatches(`Fwd: ${fake}`, [repostA, repostB, denial]);

    expect(result).toEqual({ exact: [repostA, repostB], near: [denial] });
  });

  it("says near when only the wording differs, and nothing when the relay found nothing", async () => {
    expect(await groupMatches(fake, [denial])).toEqual({ exact: [], near: [denial] });
    expect(await groupMatches(fake, [])).toEqual({ exact: [], near: [] });
  });
});

describe("verifyClaim", () => {
  it("rejects when relay is offline instead of saying nothing found", async () => {
    const offlineRelay = { connected: false } as unknown as Relay;
    await expect(verifyClaim(offlineRelay, "Mid-sem postponed")).rejects.toThrow(
      /Relay is offline/,
    );
  });

  it("rejects if connection drops before EOSE", async () => {
    let isConnected = true;
    const droppingRelay = {
      get connected() {
        return isConnected;
      },
      subscribe(_filters: Filter[], callbacks: { oneose?: () => void }) {
        queueMicrotask(() => {
          isConnected = false;
          callbacks.oneose?.();
        });
        return { close() {} };
      },
    } as unknown as Relay;

    await expect(verifyClaim(droppingRelay, "Mid-sem postponed")).rejects.toThrow(
      /Connection lost/,
    );
  });

  it("also asks for officials' posts alone, so reposts can't push them out", async () => {
    let asked: Filter[] = [];
    const relay = {
      connected: true,
      subscribe(filters: Filter[], callbacks: { oneose?: () => void }) {
        asked = filters;
        queueMicrotask(() => callbacks.oneose?.());
        return { close() {} };
      },
    } as unknown as Relay;

    await verifyClaim(relay, "Fwd: Mid-sem postponed", ["dept"]);

    const search = {
      kinds: [1, 1068, 31922, 31923, 30023],
      search: "Mid-sem postponed",
      limit: 20,
    };
    expect(asked).toEqual([search, { ...search, authors: ["dept"] }]);
  });
});
