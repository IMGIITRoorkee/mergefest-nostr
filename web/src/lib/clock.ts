import { useSyncExternalStore } from "react";
import type { RelayInformation } from "nostr-tools/nip11";

// How far the relay's clock is ahead of this computer's, in milliseconds: negative when the
// computer is fast. It stays 0, so we trust the computer, until the relay tells us its time.
let offsetMs = 0;
const listeners = new Set<() => void>();

// Date has whole seconds and the request takes time, so a correct clock can look a few seconds
// off. Only warn when it's clearly wrong; the relay refuses posts 15 minutes in the future.
const WARN_AFTER_MS = 2 * 60_000;

/** Now, in milliseconds, by the relay's clock when we know it. */
export function nowMs(): number {
  return Date.now() + offsetMs;
}

/** Now, in Unix seconds, by the relay's clock when we know it. Use it for every created_at. */
export function nowSeconds(): number {
  return Math.floor(nowMs() / 1000);
}

function setOffset(ms: number) {
  if (ms === offsetMs) return;
  offsetMs = ms;
  for (const notify of listeners) notify();
}

/**
 * The offset from a response's Date header, or null if there isn't one we can read.
 * `sentAt` and `receivedAt` are Date.now() around the request.
 */
export function offsetFromDate(date: string | null, sentAt: number, receivedAt: number) {
  const serverTime = date ? Date.parse(date) : NaN;
  if (Number.isNaN(serverTime)) return null;
  // The relay wrote Date somewhere during the request, and cut it to the whole second, so
  // compare the middle of that second with the middle of the request.
  return serverTime + 500 - (sentAt + receivedAt) / 2;
}

/**
 * Like nostr-tools' fetchRelayInformation, but also sets our clock by the Date the relay sends
 * with it. If the relay can't be reached, we go back to the computer's clock.
 */
export async function fetchRelayInformation(url: string): Promise<RelayInformation> {
  const sentAt = Date.now();
  let response: Response;
  try {
    response = await fetch(url.replace(/^ws/, "http"), {
      headers: { Accept: "application/nostr+json" },
      cache: "no-store",
    });
  } catch (err) {
    setOffset(0);
    throw err;
  }
  // The relay has to list Date in Access-Control-Expose-Headers, or this is null.
  setOffset(offsetFromDate(response.headers.get("Date"), sentAt, Date.now()) ?? 0);
  return response.json();
}

/** "Your clock is 21 minutes fast." or null when it's close enough to the relay's. */
export function clockWarning(offset: number): string | null {
  if (Math.abs(offset) <= WARN_AFTER_MS) return null;
  const minutes = Math.round(Math.abs(offset) / 60_000);
  const hours = Math.floor(minutes / 60);
  const amount =
    hours < 2
      ? `${minutes} minutes`
      : `${hours} hours` + (minutes % 60 ? ` ${minutes % 60} minutes` : "");
  return `Your clock is ${amount} ${offset < 0 ? "fast" : "slow"}.`;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The current offset, re-rendering when it changes. */
export function useClockOffset(): number {
  return useSyncExternalStore(subscribe, () => offsetMs);
}

/** For tests: forget what the relay said. */
export function resetClock() {
  setOffset(0);
}
