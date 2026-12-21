import { describe, expect, it } from "vitest";
import { generateSecretKey, getPublicKey, verifyEvent, type Event } from "nostr-tools";
import {
  addPost,
  buildLikeEvent,
  countLikes,
  emptyFeed,
  formatFullTime,
  formatTime,
  isLikeEvent,
  newPostCount,
  newPostsLabel,
  parseProfile,
  receivePost,
  showWaiting,
  targetPostId,
  type FeedPosts,
} from "../src/lib/posts";
import { storedKeySigner } from "../src/lib/signer";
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

describe("receivePost", () => {
  const me = "b".repeat(64);
  const mine = (id: string, createdAt: number) => ({ ...event(id, createdAt), pubkey: me });
  const ids = (feed: FeedPosts) => ({
    shown: feed.shown.map((p) => p.id),
    waiting: feed.waiting.map((p) => p.id),
  });
  const reading = { hold: true, me };

  const onScreen = receivePost(emptyFeed, event("old", 100), { hold: false });

  it("shows posts straight away when not holding", () => {
    const feed = receivePost(onScreen, event("new", 200), { hold: false, me });
    expect(ids(feed)).toEqual({ shown: ["new", "old"], waiting: [] });
  });

  it("holds back posts newer than the newest one showing", () => {
    let feed = receivePost(onScreen, event("new", 200), reading);
    feed = receivePost(feed, event("newer", 300), reading);
    expect(ids(feed)).toEqual({ shown: ["old"], waiting: ["newer", "new"] });
  });

  it("never counts the same post twice", () => {
    let feed = receivePost(onScreen, event("new", 200), reading);
    const again = receivePost(feed, event("new", 200), reading);
    expect(again).toBe(feed);
    // Nor one that's already on screen, as a relay sends again after a reconnect.
    feed = showWaiting(feed);
    expect(receivePost(feed, event("new", 200), reading)).toBe(feed);
  });

  it("shows a late post that is older than the newest one showing, without counting it", () => {
    const feed = receivePost(onScreen, event("late", 50), reading);
    expect(ids(feed)).toEqual({ shown: ["old", "late"], waiting: [] });
  });

  it("doesn't count a post made in the same second as the newest one showing", () => {
    const feed = receivePost(onScreen, event("same second", 100), reading);
    expect(feed.waiting).toEqual([]);
  });

  it("shows your own post straight away, without showing the others", () => {
    let feed = receivePost(onScreen, event("theirs", 200), reading);
    feed = receivePost(feed, mine("mine", 300), reading);
    expect(ids(feed)).toEqual({ shown: ["mine", "old"], waiting: ["theirs"] });
  });

  it("still counts posts made just before your own one", () => {
    let feed = receivePost(onScreen, mine("mine", 300), reading);
    feed = receivePost(feed, event("theirs", 250), reading);
    expect(ids(feed)).toEqual({ shown: ["mine", "old"], waiting: ["theirs"] });
  });

  it("replaces an edited calendar event where it is, without counting it", () => {
    const calendar = (id: string, createdAt: number, title: string) => ({
      ...event(id, createdAt),
      kind: 31923,
      tags: [
        ["d", "quiz-night"],
        ["title", title],
      ],
    });
    let feed = receivePost(onScreen, calendar("v1", 50, "Quiz night"), { hold: false });
    feed = receivePost(feed, calendar("v2", 300, "Quiz night, now in LHC 004"), reading);
    expect(ids(feed)).toEqual({ shown: ["v2", "old"], waiting: [] });
  });

  it("holds your posts like anyone else's when you're not logged in", () => {
    const feed = receivePost(onScreen, mine("mine", 300), { hold: true });
    expect(ids(feed)).toEqual({ shown: ["old"], waiting: ["mine"] });
  });
});

describe("showWaiting", () => {
  it("shows every waiting post in order", () => {
    const feed = showWaiting({
      shown: [event("old", 100)],
      waiting: [event("b", 300), event("a", 200)],
    });
    expect(feed.shown.map((p) => p.id)).toEqual(["b", "a", "old"]);
    expect(feed.waiting).toEqual([]);
  });

  it("changes nothing when nothing is waiting", () => {
    const feed = { shown: [event("old", 100)], waiting: [] };
    expect(showWaiting(feed)).toBe(feed);
  });
});

describe("newPostsLabel", () => {
  it("says post for one and posts for more", () => {
    expect(newPostsLabel(1)).toBe("1 new post");
    expect(newPostsLabel(3)).toBe("3 new posts");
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

  it("signs a valid NIP-25 kind 7 event including when liking your own post", async () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const selfLike = await buildLikeEvent(
      { id: postId, pubkey: pk },
      storedKeySigner(sk),
      1765000010,
    );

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

describe("receivePost with replies", () => {
  const rootId = "1".repeat(64);
  const elsewhere = "2".repeat(64);
  const reading = { hold: true };
  const ids = (feed: FeedPosts) => ({
    shown: feed.shown.map((p) => p.id),
    waiting: feed.waiting.map((p) => p.id),
  });
  const reply = (id: string, createdAt: number, to: string) =>
    event(id, createdAt, "a reply", 1, "c".repeat(64), [["e", to, "", "root"]]);

  const onScreen = receivePost(emptyFeed, event(rootId, 100), { hold: false });

  it("shows a reply to a thread on screen straight away, without counting it", () => {
    const feed = receivePost(onScreen, reply("r1", 300, rootId), reading);
    expect(ids(feed)).toEqual({ shown: ["r1", rootId], waiting: [] });
  });

  it("holds a reply whose thread isn't on screen, like a new post", () => {
    const feed = receivePost(onScreen, reply("r1", 300, elsewhere), reading);
    expect(ids(feed)).toEqual({ shown: [rootId], waiting: ["r1"] });
  });

  it("still counts new posts that arrive after a reply was shown", () => {
    let feed = receivePost(onScreen, reply("r1", 300, rootId), reading);
    feed = receivePost(feed, event("new", 200), reading);
    expect(ids(feed)).toEqual({ shown: ["r1", rootId], waiting: ["new"] });
  });
});

describe("newPostCount", () => {
  const rootId = "1".repeat(64);
  it("doesn't count a reply to a post that's also waiting", () => {
    const feed = {
      shown: [],
      waiting: [
        event("r1", 300, "a reply", 1, "c".repeat(64), [["e", rootId, "", "root"]]),
        event(rootId, 200),
        event("other", 100),
      ],
    };
    expect(newPostCount(feed)).toBe(2);
  });

  it("counts a reply whose thread isn't waiting, since it shows on its own", () => {
    const feed = {
      shown: [],
      waiting: [
        event("r1", 300, "a reply", 1, "c".repeat(64), [["e", "9".repeat(64), "", "root"]]),
      ],
    };
    expect(newPostCount(feed)).toBe(1);
  });
});
