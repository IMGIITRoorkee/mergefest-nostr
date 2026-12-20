import { finalizeEvent, type Event } from "nostr-tools";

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

/** Full date and time like "11 Dec, 6:05 pm". */
export function formatFullTime(createdAt: number): string {
  return new Date(createdAt * 1000).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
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
  return date.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    ...(includeYear ? { year: "numeric" } : {}),
  });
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
export function buildLikeEvent(
  post: Pick<Event, "id" | "pubkey">,
  secretKey: Uint8Array,
  createdAt = Math.floor(Date.now() / 1000),
): Event {
  return finalizeEvent(
    {
      kind: 7,
      created_at: createdAt,
      tags: [
        ["e", post.id],
        ["p", post.pubkey],
      ],
      content: "+",
    },
    secretKey,
  );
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
