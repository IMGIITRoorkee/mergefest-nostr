import { useEffect, useState } from "react";
import type { Event } from "nostr-tools";
import { MAX_UNIX_SECONDS, istDateTimeToUnix } from "./events";
import type { Row } from "./threads";

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const CLOCK_MS = 30_000;

/** When an event goes away (NIP-40), in seconds, or null if it stays. Read as the relay does: the first tag counts. */
export function expiresAt(event: Pick<Event, "tags">): number | null {
  const value = event.tags.find(([name]) => name === "expiration")?.[1];
  return value !== undefined && /^-?\d+$/.test(value) ? Number(value) : null;
}

/** `now` is in seconds, like the tag. */
export function isExpired(event: Pick<Event, "tags">, now: number): boolean {
  const at = expiresAt(event);
  return at !== null && at <= now;
}

/** Like "Expires in 2 days", "Expires in 3 hours" or "Expires in 1 minute", then "Expired". */
export function expiryLabel(at: number, now: number): string {
  const left = at - now;
  if (left <= 0) return "Expired";
  const units: [number, string][] = [
    [Math.round(left / 60), "minute"],
    [Math.round(left / HOUR), "hour"],
    [Math.round(left / DAY), "day"],
  ];
  const [minutes, hours, days] = units;
  if (minutes[0] < 1) return "Expires in less than a minute";
  const [count, unit] = minutes[0] < 60 ? minutes : hours[0] < 24 ? hours : days;
  return `Expires in ${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** What "Remove after" can be set to. */
export type RemoveAfter = "never" | "1d" | "7d" | "custom";

/**
 * The expiration tag for a new post: none, a tag, or null if the picked time can't be used.
 * `custom` is what a datetime-local input gives, like "2026-12-22T18:00", in IST.
 */
export function expirationTags(after: RemoveAfter, custom: string, now: number): string[][] | null {
  if (after === "never") return [];
  let at = now + (after === "1d" ? DAY : 7 * DAY);
  if (after === "custom") {
    const [date, time] = custom.split("T");
    at = date && time ? istDateTimeToUnix(date, time) : NaN;
  }
  return at > now && at <= MAX_UNIX_SECONDS ? [["expiration", String(at)]] : null;
}

/**
 * Take expired posts out of threads. One that still has replies to show stays as a row marked
 * `expired`, so that they keep their place and it's clear what's missing. Posts in `replyingTo`
 * have a reply being written under them, so they stay until it's sent or cancelled.
 */
export function hideExpired(
  threads: Row[][],
  now: number,
  replyingTo: ReadonlySet<string> = new Set(),
): Row[][] {
  return threads
    .map((rows) => {
      const kept: Row[] = [];
      // Rows are in reading order, so going backwards visits every reply before its parent.
      // This is how deep the nearest kept row after this one is.
      let next = 0;
      for (const row of [...rows].reverse()) {
        const expired = isExpired(row.event, now) && !replyingTo.has(row.event.id);
        if (expired && next <= row.depth) continue;
        kept.unshift(expired ? { ...row, expired } : row);
        next = row.depth;
      }
      return kept;
    })
    .filter((rows) => rows.length > 0);
}

/**
 * The time in seconds, kept up to date as the labels count down and as each event expires.
 * `beforeChange` runs just before the page changes.
 */
export function useExpiryClock(events: Event[], beforeChange?: () => void): number {
  const [now, setNow] = useState(() => Date.now() / 1000);

  // Also catches up after a phone or laptop sleeps, as long timers come late then.
  useEffect(() => {
    const id = setInterval(() => {
      beforeChange?.();
      setNow(Date.now() / 1000);
    }, CLOCK_MS);
    return () => clearInterval(id);
  }, [beforeChange]);

  useEffect(() => {
    const due = events.map(expiresAt).filter((at) => at !== null && at > now) as number[];
    const wait = Math.min(...due) * 1000 - Date.now();
    if (wait > CLOCK_MS) return; // The clock above gets there first.
    const id = setTimeout(
      () => {
        beforeChange?.();
        setNow(Date.now() / 1000);
      },
      Math.max(0, wait),
    );
    return () => clearTimeout(id);
  }, [events, now, beforeChange]);

  return now;
}
