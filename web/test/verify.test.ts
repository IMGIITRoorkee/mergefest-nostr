import { describe, expect, it } from "vitest";
import type { Event, Filter, Relay } from "nostr-tools";
import {
  classifyMatch,
  evaluateCandidates,
  normalizeForwardedText,
  searchTokens,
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

describe("searchTokens", () => {
  it("handles Hindi words and returns empty for non-searchable input", () => {
    expect(searchTokens("मिड-सेम परीक्षा सोमवार को रद्द")).toEqual([
      "मिड",
      "सेम",
      "परीक्षा",
      "सोमवार",
      "को",
      "रद्द",
    ]);
    expect(searchTokens("")).toEqual([]);
    expect(searchTokens("   ??? ... 🔥 ")).toEqual([]);
    expect(searchTokens("the and of")).toEqual([]);
  });
});

describe("classifyMatch", () => {
  const quizPost = "General quiz this Friday, 6 pm, LHC. Teams of two, no registration.";
  const meeraPost = "Anyone up for the quiz on Friday? Need a teammate.";
  const mathsPost =
    "The mid-sem schedule is unchanged. Please ignore the screenshot going around that says it was postponed: it did not come from this office.";
  const hindiPost = "मिड-सेम परीक्षा स्थगित नहीं हुई है। कृपया अफवाहों पर ध्यान न दें।";

  it("treats forwarded copies with extra spaces as exact", () => {
    expect(
      classifyMatch(
        "Fwd:   general quiz   this Friday, 6 pm, LHC. Teams of two, no registration.",
        quizPost,
      ),
    ).toBe("exact");
  });

  it("matches changed wording and inflections as near", () => {
    expect(classifyMatch("General quiz this Saturday, 6 pm, LHC.", quizPost)).toBe("near");
    expect(classifyMatch("Mid-sem postponed to Monday. Official.", mathsPost)).toBe("near");
    expect(classifyMatch("Maths mid-sem postponed to Monday. Official.", mathsPost)).toBe("near");
    expect(classifyMatch("mid sem postponing", mathsPost)).toBe("near");
  });

  it("does not match short unrelated queries like 'Friday is a holiday'", () => {
    expect(classifyMatch("Friday is a holiday", quizPost)).toBe("none");
    expect(classifyMatch("Friday is a holiday", meeraPost)).toBe("none");
    expect(classifyMatch("Free pizza in the hostel mess tomorrow.", quizPost)).toBe("none");
  });

  it("matches Hindi notices and rejects unrelated Hindi text or empty queries", () => {
    expect(classifyMatch("मिड-सेम परीक्षा सोमवार को रद्द", hindiPost)).toBe("near");
    expect(classifyMatch("आज रात मेस में राजमा चावल", hindiPost)).toBe("none");
    expect(classifyMatch("???", quizPost)).toBe("none");
    expect(classifyMatch("the and of", quizPost)).toBe("none");
  });
});

describe("evaluateCandidates", () => {
  it("keeps related near matches visible alongside exact matches and shows all exact signers", () => {
    const studentRepostA = makeEvent(
      "1".repeat(64),
      "Maths mid-sem postponed to Monday. Official.",
      "a".repeat(64),
    );
    const studentRepostB = makeEvent(
      "2".repeat(64),
      "Maths mid-sem postponed to Monday. Official.",
      "b".repeat(64),
    );
    const deptDenial = makeEvent(
      "3".repeat(64),
      "The mid-sem schedule is unchanged. Please ignore the screenshot going around that says it was postponed: it did not come from this office.",
      "c".repeat(64),
    );

    const result = evaluateCandidates("Fwd: Maths mid-sem postponed to Monday. Official.", [
      studentRepostA,
      studentRepostB,
      deptDenial,
    ]);
    expect(result.status).toBe("exact");
    expect(result.exact).toEqual([studentRepostA, studentRepostB]);
    expect(result.near).toEqual([deptDenial]);
  });

  it("returns empty when query has no searchable words", () => {
    const post = makeEvent("1".repeat(64), "Quiz this Friday.");
    expect(evaluateCandidates("???", [post])).toEqual({ status: "empty", exact: [], near: [] });
  });

  it("returns none when no candidates match", () => {
    const unrelated = makeEvent("3".repeat(64), "Astronomy session on the roof at 9 pm.");
    expect(evaluateCandidates("All classes cancelled tomorrow.", [unrelated])).toEqual({
      status: "none",
      exact: [],
      near: [],
    });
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
});
