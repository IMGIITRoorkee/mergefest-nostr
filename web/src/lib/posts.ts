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

/** Like "11 Dec, 6:05 pm". */
export function formatTime(createdAt: number): string {
  return new Date(createdAt * 1000).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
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

export const REPOST_KIND = 6;

export type RepostResolution =
  | { status: "ok"; original: Event; verified: boolean; source: "embedded" | "relay" }
  | { status: "hidden"; targetId: string }
  | { status: "missing"; targetId: string };

export function repostTargetId(event: Event): string | null {
  return targetPostId(event);
}

export function parseEmbeddedRepost(repost: Event): Event | null {
  if (!repost.content || repost.content.trim() === "") return null;
  try {
    const parsed = JSON.parse(repost.content) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const candidate = parsed as Event;
    if (
      typeof candidate.id !== "string" ||
      typeof candidate.pubkey !== "string" ||
      typeof candidate.sig !== "string" ||
      typeof candidate.kind !== "number" ||
      typeof candidate.created_at !== "number" ||
      !Array.isArray(candidate.tags) ||
      typeof candidate.content !== "string"
    ) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

export function resolveRepostTarget(
  event: Event,
  lookupById?: (id: string) => Event | undefined,
): Pick<Event, "id" | "pubkey"> {
  let current: Event = event;
  const seen = new Set<string>([current.id]);

  while (current.kind === REPOST_KIND) {
    const embedded = parseEmbeddedRepost(current);
    if (embedded && !seen.has(embedded.id)) {
      seen.add(embedded.id);
      current = embedded;
      continue;
    }
    const targetId = repostTargetId(current);
    if (!targetId || seen.has(targetId)) break;
    const fetched = lookupById?.(targetId);
    if (!fetched) return { id: targetId, pubkey: current.pubkey };
    seen.add(fetched.id);
    current = fetched;
  }

  return { id: current.id, pubkey: current.pubkey };
}

export function buildRepostEvent(
  target: Event,
  secretKey: Uint8Array,
  relayUrl?: string,
  lookupById?: (id: string) => Event | undefined,
  createdAt = Math.floor(Date.now() / 1000),
): Event {
  const rootTarget = resolveRepostTarget(target, lookupById);
  const rootEvent =
    rootTarget.id === target.id ? target : lookupById?.(rootTarget.id) ?? target;
  const eTag = relayUrl ? ["e", rootEvent.id, relayUrl] : ["e", rootEvent.id];

  return finalizeEvent(
    {
      kind: REPOST_KIND,
      created_at: createdAt,
      tags: [eTag, ["p", rootEvent.pubkey]],
      content: JSON.stringify(rootEvent),
    },
    secretKey,
  );
}

export async function resolveRepostEvent(
  repost: Event,
  deps: {
    isHidden: (eventId: string) => boolean | Promise<boolean>;
    fetchById: (eventId: string) => Promise<Event | null>;
    verifyEventFn?: (event: Event) => boolean;
  },
): Promise<RepostResolution> {
  const targetId = repostTargetId(repost);
  if (!targetId) return { status: "missing", targetId: "" };

  if (await deps.isHidden(targetId)) {
    return { status: "hidden", targetId };
  }

  const verify = deps.verifyEventFn ?? (() => true);
  const embedded = parseEmbeddedRepost(repost);
  if (embedded && embedded.id === targetId && verify(embedded)) {
    if ((await deps.isHidden(embedded.pubkey)) || (await deps.isHidden(embedded.id))) {
      return { status: "hidden", targetId };
    }
    return { status: "ok", original: embedded, verified: true, source: "embedded" };
  }

  const fetched = await deps.fetchById(targetId);
  if (!fetched || !verify(fetched)) {
    return { status: "missing", targetId };
  }
  if (await deps.isHidden(fetched.id)) {
    return { status: "hidden", targetId };
  }
  return { status: "ok", original: fetched, verified: true, source: "relay" };
}
