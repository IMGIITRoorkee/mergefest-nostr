// Which relays accepted each of your posts. Kept in localStorage for your last posts, so a
// reload still shows it. The posts themselves are kept too, so one that our relay hasn't
// taken yet can still be shown (and sent again) while it's only on other relays.

import { useSyncExternalStore } from "react";
import type { Event } from "nostr-tools";
import type { PublishResults, RelayResult } from "./pool";

const STORAGE_KEY = "chaupal:post-relays";
const KEEP = 100;

type Saved = {
  order: string[];
  results: Record<string, PublishResults>;
  events?: Record<string, Event>;
};

let cache: Saved | null = null;
const listeners = new Set<() => void>();

function load(): Saved {
  if (cache) return cache;
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (parsed && Array.isArray(parsed.order) && typeof parsed.results === "object") {
      cache = parsed as Saved;
      return cache;
    }
  } catch {
    // Broken JSON: start again.
  }
  cache = { order: [], results: {} };
  return cache;
}

function save(next: Saved) {
  cache = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage full or blocked: still shown until the page is closed.
  }
  for (const listener of [...listeners]) listener();
}

export function recordResult(eventId: string, url: string, result: RelayResult) {
  const old = load();
  const order = old.order.includes(eventId) ? old.order : [...old.order, eventId];
  const results = { ...old.results, [eventId]: { ...old.results[eventId], [url]: result } };
  const events = { ...old.events };
  while (order.length > KEEP) {
    const dropped = order.shift()!;
    delete results[dropped];
    delete events[dropped];
  }
  save({ order, results, events });
}

/** Keep a copy of a post you're sending, so it can be shown before our relay has it. */
export function recordPost(event: Event) {
  const old = load();
  if (old.events?.[event.id]) return;
  const order = old.order.includes(event.id) ? old.order : [...old.order, event.id];
  save({ ...old, order, events: { ...old.events, [event.id]: event } });
}

let pendingMemo: { saved: Saved; key: string; posts: Event[] } | null = null;

/**
 * Your posts that our relay hasn't accepted yet, newest first. The campus feed only reads
 * our relay, so without this a post that only reached other relays would vanish.
 */
export function pendingPosts(pubkey: string, ourUrl: string): Event[] {
  const saved = load();
  const key = pubkey + " " + ourUrl;
  if (pendingMemo && pendingMemo.saved === saved && pendingMemo.key === key) {
    return pendingMemo.posts;
  }
  const posts = Object.values(saved.events ?? {})
    .filter(
      (event) =>
        event.pubkey === pubkey &&
        // Still waiting for an answer isn't a problem yet; a refusal or no connection is.
        !["accepted", "sending", undefined].includes(saved.results[event.id]?.[ourUrl]?.status),
    )
    .sort((a, b) => b.created_at - a.created_at);
  pendingMemo = { saved, key, posts };
  return posts;
}

export function resultsFor(eventId: string): PublishResults | undefined {
  return load().results[eventId];
}

/** Forget the in-memory copy, for tests that clear localStorage. */
export function resetPostStatus() {
  cache = null;
  pendingMemo = null;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePendingPosts(pubkey: string | null, ourUrl: string): Event[] {
  return useSyncExternalStore(subscribe, () => (pubkey ? pendingPosts(pubkey, ourUrl) : NONE));
}
const NONE: Event[] = [];

export function usePostStatus(eventId: string): PublishResults | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => resultsFor(eventId),
  );
}
