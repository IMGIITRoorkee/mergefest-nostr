import { finalizeEvent, type Event, type EventTemplate } from "nostr-tools";
import { nowSeconds as relayNowSeconds } from "./clock";
import { isCalendarKind, parseCalendarEvent, type CalendarEvent } from "./events";

export const BOOKMARK_LIST_KIND = 10003;

export type BookmarkRef = { type: "e"; id: string } | { type: "a"; address: string };

/** Builds the NIP-51 bookmark reference for a regular post or addressable calendar event. */
export function bookmarkRefForEvent(event: Event): BookmarkRef {
  if (isCalendarKind(event.kind)) {
    const dTag = event.tags.find((t) => t[0] === "d" && typeof t[1] === "string")?.[1] ?? "";
    return { type: "a", address: `${event.pubkey}:${event.kind}:${dTag}` };
  }
  return { type: "e", id: event.id };
}

export function bookmarkRefForCalendarEvent(event: CalendarEvent): BookmarkRef {
  return { type: "a", address: `${event.pubkey}:${event.kind}:${event.dTag}` };
}

export function bookmarkKey(ref: BookmarkRef): string {
  return ref.type === "e" ? `e:${ref.id}` : `a:${ref.address}`;
}

/**
 * Picks the winning NIP-51 bookmark list (kind 10003) for `pubkey`:
 * newest `created_at` wins, tie-broken by lowest event `id` per NIP-01.
 */
export function selectNewestBookmarkList(events: readonly Event[], pubkey: string): Event | null {
  let winner: Event | null = null;
  for (const event of events) {
    if (event.kind !== BOOKMARK_LIST_KIND || event.pubkey !== pubkey) continue;
    if (
      winner === null ||
      event.created_at > winner.created_at ||
      (event.created_at === winner.created_at && event.id < winner.id)
    ) {
      winner = event;
    }
  }
  return winner;
}

/** Extracts deduplicated bookmark references in saved order while preserving non-bookmark tags. */
export function parseBookmarkList(listEvent: Event | null): {
  refs: BookmarkRef[];
  keys: Set<string>;
  preservedTags: string[][];
} {
  const refs: BookmarkRef[] = [];
  const keys = new Set<string>();
  const preservedTags: string[][] = [];

  if (!listEvent) return { refs, keys, preservedTags };

  for (const tag of listEvent.tags) {
    const [name, value] = tag;
    if (name === "e" && typeof value === "string" && value.trim()) {
      const ref: BookmarkRef = { type: "e", id: value };
      const key = bookmarkKey(ref);
      if (!keys.has(key)) {
        keys.add(key);
        refs.push(ref);
      }
    } else if (name === "a" && typeof value === "string" && value.trim()) {
      const ref: BookmarkRef = { type: "a", address: value };
      const key = bookmarkKey(ref);
      if (!keys.has(key)) {
        keys.add(key);
        refs.push(ref);
      }
    } else {
      preservedTags.push([...tag]);
    }
  }

  return { refs, keys, preservedTags };
}

/** Builds an unsigned kind 10003 template toggling `target` while preserving all other tags. */
export function buildUpdatedBookmarkListTemplate(
  currentList: Event | null,
  target: BookmarkRef,
  nowSeconds = relayNowSeconds(),
): EventTemplate {
  const { refs, keys, preservedTags } = parseBookmarkList(currentList);
  const targetKey = bookmarkKey(target);
  const exists = keys.has(targetKey);

  const nextRefs = exists
    ? refs.filter((ref) => bookmarkKey(ref) !== targetKey)
    : [...refs, target];

  const bookmarkTags = nextRefs.map((ref) =>
    ref.type === "e" ? ["e", ref.id] : ["a", ref.address],
  );

  const minNextCreatedAt = currentList ? currentList.created_at + 1 : 0;
  return {
    kind: BOOKMARK_LIST_KIND,
    created_at: Math.max(nowSeconds, minNextCreatedAt),
    tags: [...preservedTags, ...bookmarkTags],
    content: currentList?.content ?? "",
  };
}

export function buildSignedBookmarkList(
  currentList: Event | null,
  target: BookmarkRef,
  secretKey: Uint8Array,
  nowSeconds = relayNowSeconds(),
): Event {
  return finalizeEvent(
    buildUpdatedBookmarkListTemplate(currentList, target, nowSeconds),
    secretKey,
  );
}

/**
 * Resolves and deduplicates bookmarked posts/events in saved order (newest saved first),
 * skipping missing or invalid items without throwing.
 */
export function resolveBookmarkedItems(items: readonly Event[], listEvent: Event | null): Event[] {
  const { refs } = parseBookmarkList(listEvent);
  if (refs.length === 0) return [];

  const postsById = new Map<string, Event>();
  const eventsByAddress = new Map<string, Event>();

  for (const item of items) {
    if (isCalendarKind(item.kind)) {
      const parsed = parseCalendarEvent(item);
      if (!parsed) continue;
      const address = `${item.pubkey}:${item.kind}:${parsed.dTag}`;
      const existing = eventsByAddress.get(address);
      if (
        !existing ||
        item.created_at > existing.created_at ||
        (item.created_at === existing.created_at && item.id < existing.id)
      ) {
        eventsByAddress.set(address, item);
      }
    } else {
      if (!postsById.has(item.id)) {
        postsById.set(item.id, item);
      }
    }
  }

  const resolved: Event[] = [];
  const seenResolved = new Set<string>();

  for (let i = refs.length - 1; i >= 0; i--) {
    const ref = refs[i];
    const match = ref.type === "e" ? postsById.get(ref.id) : eventsByAddress.get(ref.address);
    if (!match) continue;
    const dedupeKey = ref.type === "e" ? `e:${match.id}` : `a:${ref.address}`;
    if (seenResolved.has(dedupeKey)) continue;
    seenResolved.add(dedupeKey);
    resolved.push(match);
  }

  return resolved;
}
