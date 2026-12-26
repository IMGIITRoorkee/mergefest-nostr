import { useSyncExternalStore } from "react";

// How far the relay's clock is ahead of this computer's, in milliseconds: negative when the
// computer is fast. It stays 0, so we trust the computer, until the relay tells us its time.
let offsetMs = 0;
const listeners = new Set<() => void>();

// Date has whole seconds and the request takes time, so a correct clock can look a few seconds
// off. Only warn when it's clearly wrong; the relay refuses posts 15 minutes in the future.
const WARN_AFTER_MS = 2 * 60_000;

// Joining waits for a check, so don't let one hang on bad Wi-Fi.
const CHECK_TIMEOUT_MS = 5_000;

// How often to look for a change of the computer's clock, and how big a change counts.
const JUMP_CHECK_MS = 5_000;
const JUMP_MS = 2_000;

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

// Checks can overlap, and an old answer must not replace a newer one.
let lastStarted = 0;
let lastUsed = 0;

/**
 * Ask the relay for its time, and set our clock by it. This never fails: without an answer we
 * keep what the relay told us last, or the computer's clock if it never told us anything.
 */
export async function checkClock(url: string): Promise<void> {
  const check = ++lastStarted;
  const sentAt = Date.now();
  try {
    const response = await fetch(url.replace(/^ws/, "http"), {
      headers: { Accept: "application/nostr+json" },
      cache: "no-store",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    // The relay has to list Date in Access-Control-Expose-Headers, or this is null.
    const offset = offsetFromDate(response.headers.get("Date"), sentAt, Date.now());
    if (offset === null || check < lastUsed) return;
    lastUsed = check;
    setOffset(offset);
  } catch {
    // We can't reach the relay. useRelay checks again when it's back.
  }
}

/**
 * Check the clock now, and again when it may have been changed: when the tab is shown again,
 * and when the time jumps. Returns a function that stops this.
 */
export function watchClock(url: string): () => void {
  // performance.now() only counts forward, so this stays the same until someone changes the
  // computer's clock. (On some computers it also changes after sleep. Then we check once more.)
  const clockStart = () => Date.now() - performance.now();
  let start = clockStart();

  function check() {
    start = clockStart();
    void checkClock(url);
  }
  function checkIfShown() {
    if (document.visibilityState === "visible") check();
  }

  check();
  const timer = setInterval(() => {
    if (Math.abs(clockStart() - start) > JUMP_MS) check();
  }, JUMP_CHECK_MS);
  document.addEventListener("visibilitychange", checkIfShown);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", checkIfShown);
  };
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
  lastUsed = ++lastStarted; // Ignore checks that are still running.
  setOffset(0);
}
