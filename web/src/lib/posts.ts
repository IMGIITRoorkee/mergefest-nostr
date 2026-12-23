import type { Event } from "nostr-tools";
import type { Signer } from "./signer";
import { replacementAddress, upsertFeedItem } from "./events";
import { parseThread } from "./threads";

/** What a kind 0 event says about a person or club (NIP-01). */
export type Profile = {
  name?: string;
  about?: string;
  picture?: string;
  createdAt: number;
};

/** Add a post to a list kept newest first, skipping it if it's already there. */
export function addPost(posts: Event[], post: Event): Event[] {
  if (posts.some((p) => p.id === post.id)) return posts;
  return [...posts, post].sort((a, b) => b.created_at - a.created_at);
}

/**
 * The posts in a feed: the ones on screen, and new ones held back while you're reading further
 * down, so that they don't push down what you're reading. Both are newest first.
 */
export type FeedPosts = { shown: Event[]; waiting: Event[] };

export const emptyFeed: FeedPosts = { shown: [], waiting: [] };

/**
 * Add a post or calendar event that has just arrived. With `hold`, one newer than everything on
 * screen waits instead of being shown. Your own posts always show, and so does a late post older
 * than what's on screen: it isn't new, so it isn't held or counted. A new version of a calendar
 * event already in the feed replaces it where it is, since it's an edit and not a new post.
 * `me` is your public key, if you have one.
 */
export function receivePost(
  feed: FeedPosts,
  post: Event,
  { hold, me }: { hold: boolean; me?: string },
): FeedPosts {
  const has = (p: Event) => p.id === post.id;
  if (feed.shown.some(has) || feed.waiting.some(has)) return feed;

  const address = replacementAddress(post);
  if (address !== null) {
    const sameEvent = (p: Event) => replacementAddress(p) === address;
    if (feed.waiting.some(sameEvent))
      return { ...feed, waiting: upsertFeedItem(feed.waiting, post) };
    if (feed.shown.some(sameEvent)) return { ...feed, shown: upsertFeedItem(feed.shown, post) };
  }

  // A reply to a thread that's on screen shows straight away, in its thread, and isn't counted.
  // It doesn't go to the top, so the "new posts" button couldn't show it to you, and the feed
  // keeps your place if it lands above what you're reading.
  const thread = post.kind === 1 ? parseThread(post.tags) : null;
  if (thread) {
    const inThread = (p: Event) => p.id === thread.parentId || p.id === thread.rootId;
    if (feed.shown.some(inThread)) return { ...feed, shown: upsertFeedItem(feed.shown, post) };
  }

  const mine = me !== undefined && post.pubkey === me;
  // Your own post goes to the top straight away, so it can't be what we compare with: anything
  // others posted in the meantime would then look old, and wouldn't be counted. Replies are left
  // out for the same reason, since they show in their threads, not at the top.
  const newestShown =
    feed.shown.find((p) => p.pubkey !== me && !(p.kind === 1 && parseThread(p.tags)))?.created_at ??
    -Infinity;
  if (hold && !mine && post.created_at > newestShown) {
    return { ...feed, waiting: upsertFeedItem(feed.waiting, post) };
  }
  return { ...feed, shown: upsertFeedItem(feed.shown, post) };
}

/** Show every post that was waiting. */
export function showWaiting(feed: FeedPosts): FeedPosts {
  if (feed.waiting.length === 0) return feed;
  return { shown: feed.waiting.reduce(upsertFeedItem, feed.shown), waiting: [] };
}

/**
 * How many new posts the button stands for. A reply to a post that's also waiting shows inside
 * that post's thread once they're shown, so it isn't counted as a post of its own.
 */
export function newPostCount(feed: FeedPosts): number {
  const waitingIds = new Set(feed.waiting.map((p) => p.id));
  return feed.waiting.filter((p) => {
    const thread = p.kind === 1 ? parseThread(p.tags) : null;
    return !(thread && (waitingIds.has(thread.parentId) || waitingIds.has(thread.rootId)));
  }).length;
}

/** Like "1 new post" or "3 new posts". */
export function newPostsLabel(count: number): string {
  return `${count} new ${count === 1 ? "post" : "posts"}`;
}

/** Read a kind 0 event. Its content is JSON written by any app, so check everything. */
export function parseProfile(event: Event): Profile | null {
  try {
    const data = JSON.parse(event.content);
    if (typeof data !== "object" || data === null) return null;
    const text = (value: unknown) => (typeof value === "string" ? value : undefined);
    return {
      name: text(data.name),
      about: text(data.about),
      picture: text(data.picture),
      createdAt: event.created_at,
    };
  } catch {
    return null;
  }
}

// Reuse the locale formatters when rendering hundreds of timestamps on a feed page.
const fullTime = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
});
const shortDate = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" });
const dateWithYear = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** Full date and time like "11 Dec, 6:05 pm". */
export function formatFullTime(createdAt: number): string {
  const date = new Date(createdAt * 1000);
  return Number.isNaN(date.getTime()) ? "Invalid Date" : fullTime.format(date);
}

/** Relative time like "just now", "5m", "3h", "yesterday", "3d", or a date for older posts. */
export function formatTime(createdAt: number, now = Math.floor(Date.now() / 1000)): string {
  const diff = now - createdAt;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  const days = Math.floor(diff / 86400);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days}d`;

  const date = new Date(createdAt * 1000);
  const nowDate = new Date(now * 1000);
  const includeYear = date.getFullYear() !== nowDate.getFullYear();
  if (Number.isNaN(date.getTime())) return "Invalid Date";
  return (includeYear ? dateWithYear : shortDate).format(date);
}

/** Per NIP-25, kind 7 with content "+" or "" is a like/upvote. */
export function isLikeEvent(event: Event): boolean {
  return event.kind === 7 && (event.content === "+" || event.content === "");
}

/** Per NIP-25, the target event id is the last "e" tag on the reaction event. */
export function targetPostId(event: Event): string | null {
  for (let i = event.tags.length - 1; i >= 0; i--) {
    const tag = event.tags[i];
    if (tag[0] === "e" && typeof tag[1] === "string" && tag[1].length > 0) {
      return tag[1];
    }
  }
  return null;
}

/** Build and sign a NIP-25 like event (kind 7) for a post. */
export async function buildLikeEvent(
  post: Pick<Event, "id" | "pubkey">,
  signer: Signer,
  createdAt = Math.floor(Date.now() / 1000),
): Promise<Event> {
  return signer.signEvent({
    kind: 7,
    created_at: createdAt,
    tags: [
      ["e", post.id],
      ["p", post.pubkey],
    ],
    content: "+",
  });
}

/** Count unique likers for a post and whether viewerPubkey is among them. */
export function countLikes(
  reactions: Iterable<Event>,
  postId: string,
  viewerPubkey?: string | null,
): { count: number; likedByMe: boolean } {
  const likers = new Set<string>();
  for (const event of reactions) {
    if (!isLikeEvent(event)) continue;
    if (targetPostId(event) !== postId) continue;
    likers.add(event.pubkey);
  }
  return {
    count: likers.size,
    likedByMe: Boolean(viewerPubkey && likers.has(viewerPubkey)),
  };
}
