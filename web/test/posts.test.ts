import { describe, expect, it } from "vitest";
import { generateSecretKey, getPublicKey, verifyEvent, type Event } from "nostr-tools";
import {
  addPost,
  buildLikeEvent,
  countLikes,
  formatFullTime,
  formatTime,
  isLikeEvent,
  parseProfile,
  targetPostId,
} from "../src/lib/posts";

function event(
  id: string,
  createdAt: number,
  content = "",
  kind = 1,
  pubkey = "a".repeat(64),
  tags: string[][] = [],
): Event {
  return { id, pubkey, created_at: createdAt, kind, tags, content, sig: "" };
}

describe("addPost", () => {
  it("keeps posts newest first", () => {
    let posts: Event[] = [];
    posts = addPost(posts, event("b", 200));
    posts = addPost(posts, event("a", 100));
    posts = addPost(posts, event("c", 300));
    expect(posts.map((p) => p.id)).toEqual(["c", "b", "a"]);
  });

  it("skips a post it already has", () => {
    const posts = addPost([], event("a", 100));
    expect(addPost(posts, event("a", 100))).toBe(posts);
  });
});

describe("parseProfile", () => {
  it("reads name, about and picture", () => {
    const profile = parseProfile(event("p", 5, '{"name":"Quiz Club","about":"Fridays"}', 0));
    expect(profile).toEqual({
      name: "Quiz Club",
      about: "Fridays",
      picture: undefined,
      createdAt: 5,
    });
  });

  it("ignores broken or odd content", () => {
    expect(parseProfile(event("p", 5, "not json", 0))).toBeNull();
    expect(parseProfile(event("p", 5, "null", 0))).toBeNull();
    expect(parseProfile(event("p", 5, '{"name": 42}', 0))?.name).toBeUndefined();
  });
});

describe("formatTime", () => {
  // 19 Dec 2026, 12:00 UTC (midday avoids midnight boundary drift across timezones)
  const now = Math.floor(Date.UTC(2026, 11, 19, 12, 0, 0) / 1000);

  it("shows just now for under a minute and slight clock skew", () => {
    expect(formatTime(now + 10, now)).toBe("just now");
    expect(formatTime(now, now)).toBe("just now");
    expect(formatTime(now - 59, now)).toBe("just now");
  });

  it("shows minutes for 1 to 59 minutes ago", () => {
    expect(formatTime(now - 60, now)).toBe("1m");
    expect(formatTime(now - 5 * 60, now)).toBe("5m");
    expect(formatTime(now - 3599, now)).toBe("59m");
  });

  it("shows hours for 1 to 23 hours ago", () => {
    expect(formatTime(now - 3600, now)).toBe("1h");
    expect(formatTime(now - 3 * 3600, now)).toBe("3h");
    expect(formatTime(now - 86399, now)).toBe("23h");
  });

  it("shows yesterday for 24 to under 48 hours ago", () => {
    expect(formatTime(now - 86400, now)).toBe("yesterday");
    expect(formatTime(now - 2 * 86400 + 1, now)).toBe("yesterday");
  });

  it("shows days for 2 to 6 days ago", () => {
    expect(formatTime(now - 2 * 86400, now)).toBe("2d");
    expect(formatTime(now - 6 * 86400, now)).toBe("6d");
  });

  it("shows the date for a week or older, adding the year for previous years", () => {
    expect(formatTime(now - 7 * 86400, now)).toBe("12 Dec");
    expect(formatTime(now - 8 * 86400, now)).toBe("11 Dec");

    const lastYear = Math.floor(Date.UTC(2025, 11, 11, 12, 0, 0) / 1000);
    expect(formatTime(lastYear, now)).toBe(
      new Date(lastYear * 1000).toLocaleDateString("en-IN", {
        day: "numeric",
        month: "short",
        year: "numeric",
      }),
    );
  });

  it("keeps full date and time formatting for the tooltip", () => {
    const eightDaysAgo = now - 8 * 86400;
    expect(formatFullTime(eightDaysAgo)).toBe(
      new Date(eightDaysAgo * 1000).toLocaleString("en-IN", {
        day: "numeric",
        month: "short",
        hour: "numeric",
        minute: "2-digit",
      }),
    );
  });
});

describe("NIP-25 likes", () => {
  const rootId = "0".repeat(64);
  const postId = "1".repeat(64);
  const replyId = "2".repeat(64);
  const authorKey = "a".repeat(64);
  const alice = "b".repeat(64);
  const bob = "c".repeat(64);

  it("treats + and empty content as likes, while rejecting -, emojis, and non-kind-7 events", () => {
    expect(isLikeEvent(event("r1", 10, "+", 7))).toBe(true);
    expect(isLikeEvent(event("r2", 10, "", 7))).toBe(true);
    expect(isLikeEvent(event("r3", 10, " + ", 7))).toBe(false);
    expect(isLikeEvent(event("r4", 10, "-", 7))).toBe(false);
    expect(isLikeEvent(event("r5", 10, "🔥", 7))).toBe(false);
    expect(isLikeEvent(event("r6", 10, "+", 1))).toBe(false);
  });

  it("resolves target post using only the last e tag (ignoring ancestor e tags and relay hints)", () => {
    const reactionWithHints = event("r1", 10, "+", 7, alice, [
      ["e", rootId, "wss://https://example.com", "root"],
      ["e", postId, "wss://https://example.com", "reply"],
      ["p", authorKey, "wss://https://example.com"],
    ]);
    expect(targetPostId(reactionWithHints)).toBe(postId);

    expect(
      targetPostId(
        event("r2", 10, "+", 7, alice, [
          ["e", ""],
          ["p", authorKey],
        ]),
      ),
    ).toBeNull();
    expect(targetPostId(event("r3", 10, "+", 7, alice, []))).toBeNull();
  });

  it("signs a valid NIP-25 kind 7 event including when liking your own post", () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const selfLike = buildLikeEvent({ id: postId, pubkey: pk }, sk, 1765000010);

    expect(selfLike.kind).toBe(7);
    expect(selfLike.pubkey).toBe(pk);
    expect(selfLike.content).toBe("+");
    expect(selfLike.tags).toEqual([
      ["e", postId],
      ["p", pk],
    ]);
    expect(verifyEvent(selfLike)).toBe(true);
  });

  it("deduplicates repeated likes from one pubkey and ignores reactions aimed at child replies", () => {
    const reactions: Event[] = [
      // Alice likes the same post three times (including an empty-content reaction)
      event("r1", 11, "+", 7, alice, [
        ["e", postId],
        ["p", authorKey],
      ]),
      event("r2", 12, "+", 7, alice, [
        ["e", postId],
        ["p", authorKey],
      ]),
      event("r3", 13, "", 7, alice, [
        ["e", postId],
        ["p", authorKey],
      ]),
      // Bob likes once
      event("r4", 14, "+", 7, bob, [
        ["e", postId],
        ["p", authorKey],
      ]),
      // Charlie reacts to a child reply where postId is only an earlier ancestor e-tag
      event("r5", 15, "+", 7, "d".repeat(64), [
        ["e", postId],
        ["e", replyId],
        ["p", authorKey],
      ]),
      // Dave sends a downvote
      event("r6", 16, "-", 7, "e".repeat(64), [
        ["e", postId],
        ["p", authorKey],
      ]),
    ];

    expect(countLikes(reactions, postId, alice)).toEqual({ count: 2, likedByMe: true });
    expect(countLikes(reactions, replyId, "d".repeat(64))).toEqual({ count: 1, likedByMe: true });
    expect(countLikes(reactions, postId, "f".repeat(64))).toEqual({ count: 2, likedByMe: false });
    expect(countLikes(reactions, postId, null)).toEqual({ count: 2, likedByMe: false });
  });
});
