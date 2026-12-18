// Which relays accepted each of your posts. Kept in localStorage for your last posts, so a
// reload still shows it.

import { useSyncExternalStore } from "react";
import type { PublishResults, RelayResult } from "./pool";

const STORAGE_KEY = "chaupal:post-relays";
const KEEP = 100;

type Saved = { order: string[]; results: Record<string, PublishResults> };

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
  while (order.length > KEEP) delete results[order.shift()!];
  save({ order, results });
}

export function resultsFor(eventId: string): PublishResults | undefined {
  return load().results[eventId];
}

/** Forget the in-memory copy, for tests that clear localStorage. */
export function resetPostStatus() {
  cache = null;
}

export function usePostStatus(eventId: string): PublishResults | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => resultsFor(eventId),
  );
}
