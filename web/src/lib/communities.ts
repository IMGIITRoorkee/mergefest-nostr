import { finalizeEvent, type Event } from "nostr-tools";

export const COMMUNITY_KIND = 34550;
export const COMMUNITY_POST_KIND = 1111;
export const APPROVAL_KIND = 4550;

const HEX_64 = /^[0-9a-f]{64}$/;

export type Community = {
  address: string;
  pubkey: string;
  d: string;
  name: string;
  description: string;
  moderators: string[];
  event: Event;
};

export function communityAddress(pubkey: string, d: string): string {
  return `${COMMUNITY_KIND}:${pubkey}:${d}`;
}

export function firstTag(event: Pick<Event, "tags">, name: string): string | undefined {
  for (const tag of event.tags) {
    if (tag.length >= 2 && tag[0] === name && typeof tag[1] === "string") {
      return tag[1];
    }
  }
  return undefined;
}

export function parseCommunity(event: Event): Community | null {
  if (event.kind !== COMMUNITY_KIND) return null;
  const d = firstTag(event, "d")?.trim();
  if (!d) return null;
  const name = firstTag(event, "name")?.trim() || d;
  const description = firstTag(event, "description")?.trim() || "";
  const seen = new Set<string>();
  const moderators: string[] = [];
  for (const tag of event.tags) {
    if (tag.length >= 4 && tag[0] === "p" && tag[3] === "moderator" && HEX_64.test(tag[1])) {
      if (!seen.has(tag[1])) {
        seen.add(tag[1]);
        moderators.push(tag[1]);
      }
    }
  }
  return {
    address: communityAddress(event.pubkey, d),
    pubkey: event.pubkey,
    d,
    name,
    description,
    moderators,
    event,
  };
}

/** Keep the newest kind 34550 definition per community address (NIP-01 tie-break by lowest id). */
export function upsertCommunity(
  existing: Map<string, Community>,
  event: Event,
): Map<string, Community> {
  const parsed = parseCommunity(event);
  if (!parsed) return existing;
  const current = existing.get(parsed.address);
  if (current) {
    if (event.created_at < current.event.created_at) return existing;
    if (event.created_at === current.event.created_at && event.id >= current.event.id) {
      return existing;
    }
  }
  const next = new Map(existing);
  next.set(parsed.address, parsed);
  return next;
}

export function postCommunityAddress(event: Event): string | null {
  if (event.kind !== COMMUNITY_POST_KIND) return null;
  const addr = firstTag(event, "A");
  if (!addr || !addr.startsWith(`${COMMUNITY_KIND}:`)) return null;
  return addr;
}

export function isValidApproval(approval: Event, community: Community, post: Event): boolean {
  if (approval.kind !== APPROVAL_KIND) return false;
  if (!community.moderators.includes(approval.pubkey)) return false;
  if (firstTag(approval, "a") !== community.address) return false;
  if (firstTag(approval, "e") !== post.id) return false;
  if (firstTag(approval, "p") !== post.pubkey) return false;
  if (postCommunityAddress(post) !== community.address) return false;
  return true;
}

export type ClubPostBuckets = {
  approved: Event[];
  pendingForMod: Event[];
  pendingForAuthor: Event[];
};

export function partitionClubPosts(
  community: Community,
  posts: Event[],
  approvals: Event[],
  viewerPubkey: string | null,
): ClubPostBuckets {
  const clubPosts = posts
    .filter((post) => postCommunityAddress(post) === community.address)
    .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));

  const isMod = viewerPubkey !== null && community.moderators.includes(viewerPubkey);
  const approved: Event[] = [];
  const pendingForMod: Event[] = [];
  const pendingForAuthor: Event[] = [];

  for (const post of clubPosts) {
    const ok = approvals.some((approval) => isValidApproval(approval, community, post));
    if (ok) {
      approved.push(post);
    } else if (isMod) {
      pendingForMod.push(post);
    } else if (viewerPubkey !== null && post.pubkey === viewerPubkey) {
      pendingForAuthor.push(post);
    }
  }

  return { approved, pendingForMod, pendingForAuthor };
}

export function nextEventTimestamp(previousCreatedAt = 0): number {
  return Math.max(Math.floor(Date.now() / 1000), previousCreatedAt + 1);
}

export function buildCommunityEvent(
  secretKey: Uint8Array,
  input: { d: string; name: string; description: string; moderators: string[] },
  createdAt = Math.floor(Date.now() / 1000),
): Event {
  const tags: string[][] = [
    ["d", input.d.trim()],
    ["name", input.name.trim()],
    ["description", input.description.trim()],
  ];
  const seen = new Set<string>();
  for (const mod of input.moderators) {
    if (HEX_64.test(mod) && !seen.has(mod)) {
      seen.add(mod);
      tags.push(["p", mod, "", "moderator"]);
    }
  }
  return finalizeEvent(
    {
      kind: COMMUNITY_KIND,
      created_at: createdAt,
      tags,
      content: "",
    },
    secretKey,
  );
}

export function buildCommunityPostEvent(
  secretKey: Uint8Array,
  community: Community,
  content: string,
  createdAt = Math.floor(Date.now() / 1000),
): Event {
  return finalizeEvent(
    {
      kind: COMMUNITY_POST_KIND,
      created_at: createdAt,
      tags: [
        ["A", community.address],
        ["a", community.address],
        ["P", community.pubkey],
        ["p", community.pubkey],
        ["K", String(COMMUNITY_KIND)],
        ["k", String(COMMUNITY_KIND)],
      ],
      content,
    },
    secretKey,
  );
}

export function buildApprovalEvent(
  secretKey: Uint8Array,
  community: Community,
  post: Event,
  createdAt = Math.floor(Date.now() / 1000),
): Event {
  return finalizeEvent(
    {
      kind: APPROVAL_KIND,
      created_at: createdAt,
      tags: [
        ["a", community.address],
        ["e", post.id],
        ["p", post.pubkey],
        ["k", String(COMMUNITY_POST_KIND)],
      ],
      content: JSON.stringify(post),
    },
    secretKey,
  );
}
