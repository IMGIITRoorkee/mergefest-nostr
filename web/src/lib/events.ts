import type { Event } from "nostr-tools";
import { POLL_KIND } from "./polls";

export const NOTICE_KIND = 30023;
export const CALENDAR_KINDS = [31922, 31923] as const;
/** Posts, polls, calendar events and long notices. */
export const FEED_KINDS = [1, POLL_KIND, ...CALENDAR_KINDS, NOTICE_KIND];
export type CalendarKind = (typeof CALENDAR_KINDS)[number];

/** 9999-12-31T23:59:59Z — upper bound so RFC 5545 4-digit years and Date formatters never overflow. */
export const MAX_UNIX_SECONDS = 253402300799;

export type CalendarEvent = {
  id: string;
  pubkey: string;
  createdAt: number;
  kind: CalendarKind;
  dTag: string;
  title: string;
  /** YYYY-MM-DD for kind 31922, or unix timestamp (seconds) string for kind 31923. */
  start: string;
  /** Exclusive YYYY-MM-DD for kind 31922, or unix timestamp (seconds) string for kind 31923. */
  end?: string;
  location?: string;
  description: string;
  /** Original raw event tags so editing can preserve tags not shown in the form. */
  rawTags: string[][];
};

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DIGITS = /^\d+$/;

export function isCalendarKind(kind: number): kind is CalendarKind {
  return kind === 31922 || kind === 31923;
}

function tagValue(event: Pick<Event, "tags">, name: string): string | undefined {
  for (const tag of event.tags) {
    if (Array.isArray(tag) && tag.length >= 2 && tag[0] === name && typeof tag[1] === "string") {
      return tag[1];
    }
  }
  return undefined;
}

export function isValidIsoDate(raw?: string): raw is string {
  if (!raw) return false;
  const match = ISO_DATE.exec(raw);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // Keep year <= 9998 so +1 day for exclusive end dates never overflows 4-digit years.
  if (year < 1 || year > 9998) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function isValidUnixSeconds(raw?: string): raw is string {
  if (!raw || !DIGITS.test(raw)) return false;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_UNIX_SECONDS;
}

/** Parse a NIP-52 event (kind 31922 or 31923). Returns null when `start` or `end` is broken or out of range. */
export function parseCalendarEvent(event: Event): CalendarEvent | null {
  if (!isCalendarKind(event.kind)) return null;

  const startRaw = tagValue(event, "start")?.trim();
  const endRaw = tagValue(event, "end")?.trim();
  const rawTags = event.tags.map((tag) => [...tag]);

  if (event.kind === 31922) {
    if (!isValidIsoDate(startRaw)) return null;
    if (endRaw !== undefined && endRaw !== "" && !isValidIsoDate(endRaw)) return null;
    const end = endRaw && endRaw > startRaw ? endRaw : undefined;
    return {
      id: event.id,
      pubkey: event.pubkey,
      createdAt: event.created_at,
      kind: 31922,
      dTag: tagValue(event, "d") ?? event.id,
      title: resolveTitle(event),
      start: startRaw,
      end,
      location: tagValue(event, "location")?.trim() || undefined,
      description: event.content.trim(),
      rawTags,
    };
  }

  if (!isValidUnixSeconds(startRaw)) return null;
  if (endRaw !== undefined && endRaw !== "" && !isValidUnixSeconds(endRaw)) return null;
  const end = endRaw && Number(endRaw) > Number(startRaw) ? endRaw : undefined;

  return {
    id: event.id,
    pubkey: event.pubkey,
    createdAt: event.created_at,
    kind: 31923,
    dTag: tagValue(event, "d") ?? event.id,
    title: resolveTitle(event),
    start: startRaw,
    end,
    location: tagValue(event, "location")?.trim() || undefined,
    description: event.content.trim(),
    rawTags,
  };
}

function resolveTitle(event: Event): string {
  const tagged = (tagValue(event, "title") ?? tagValue(event, "name") ?? "").trim();
  if (tagged) return tagged;
  const firstLine = event.content.trim().split(/\r?\n/)[0]?.trim();
  return firstLine || "Untitled event";
}

export function replacementAddress(event: Event): string | null {
  if (!isCalendarKind(event.kind) && event.kind !== NOTICE_KIND) return null;
  const dTag = event.tags.find(([name]) => name === "d")?.[1] ?? "";
  return `${event.pubkey}:${event.kind}:${dTag}`;
}

/** Add a feed item, replacing older versions of the same event. */
export function upsertFeedItem(items: Event[], incoming: Event): Event[] {
  const address = replacementAddress(incoming);
  if (address === null) {
    if (items.some((item) => item.id === incoming.id)) return items;
    return [...items, incoming].sort((a, b) => b.created_at - a.created_at);
  }

  const existingIndex = items.findIndex((item) => replacementAddress(item) === address);
  if (existingIndex === -1) {
    return [...items, incoming].sort((a, b) => b.created_at - a.created_at);
  }

  const existing = items[existingIndex];
  const isNewer =
    incoming.created_at > existing.created_at ||
    (incoming.created_at === existing.created_at && incoming.id < existing.id);
  if (!isNewer) return items;

  const next = [...items];
  next[existingIndex] = incoming;
  return next.sort((a, b) => b.created_at - a.created_at);
}

const IST_DATE_FORMATTER = new Intl.DateTimeFormat("en-IN", {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "Asia/Kolkata",
});

const IST_TIME_FORMATTER = new Intl.DateTimeFormat("en-IN", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: "Asia/Kolkata",
});

function isoDateToUtcNoon(isoDate: string): Date {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
}

export function addDaysToIsoDate(isoDate: string, days: number): string {
  const dt = isoDateToUtcNoon(isoDate);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

/** Format event date & time in Asia/Kolkata (IST). */
export function formatEventSchedule(cal: CalendarEvent): { dateLabel: string; timeLabel: string } {
  if (cal.kind === 31922) {
    const startDate = isoDateToUtcNoon(cal.start);
    const startLabel = IST_DATE_FORMATTER.format(startDate);
    if (cal.end) {
      const inclusiveEnd = addDaysToIsoDate(cal.end, -1);
      if (inclusiveEnd > cal.start) {
        const endLabel = IST_DATE_FORMATTER.format(isoDateToUtcNoon(inclusiveEnd));
        return { dateLabel: `${startLabel} \u2013 ${endLabel}`, timeLabel: "Whole day" };
      }
    }
    return { dateLabel: startLabel, timeLabel: "Whole day" };
  }

  const startMs = Number(cal.start) * 1000;
  const startDt = new Date(startMs);
  const startDateLabel = IST_DATE_FORMATTER.format(startDt);
  const startTime = IST_TIME_FORMATTER.format(startDt);
  if (cal.end) {
    const endDt = new Date(Number(cal.end) * 1000);
    const endDateLabel = IST_DATE_FORMATTER.format(endDt);
    const endTime = IST_TIME_FORMATTER.format(endDt);
    if (endDateLabel !== startDateLabel) {
      return {
        dateLabel: `${startDateLabel} \u2013 ${endDateLabel}`,
        timeLabel: `${startTime} \u2013 ${endTime}`,
      };
    }
    return { dateLabel: startDateLabel, timeLabel: `${startTime} \u2013 ${endTime}` };
  }
  return { dateLabel: startDateLabel, timeLabel: startTime };
}

/** Convert IST date ("YYYY-MM-DD") and time ("HH:MM") into unix timestamp seconds. */
export function istDateTimeToUnix(isoDate: string, time24: string): number {
  const [y, m, d] = isoDate.split("-").map(Number);
  const [hh, mm] = time24.split(":").map(Number);
  // IST is UTC+05:30 (330 minutes ahead of UTC).
  const utcMs = Date.UTC(y, m - 1, d, hh, mm, 0) - 330 * 60 * 1000;
  return Math.floor(utcMs / 1000);
}

/** Convert unix timestamp seconds to IST { date: "YYYY-MM-DD", time: "HH:MM" } for form inputs. */
export function unixToIstInputs(unixSeconds: number): { date: string; time: string } {
  const istMs = unixSeconds * 1000 + 330 * 60 * 1000;
  const dt = new Date(istMs);
  return {
    date: dt.toISOString().slice(0, 10),
    time: dt.toISOString().slice(11, 16),
  };
}

export function slugifyDTag(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);

  const randomId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

  return `${base || "event"}-${randomId}`;
}

export function escapeIcsText(value: string): string {
  return value
    .replace(/\r\n|\r/g, "\n")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");
}

/** Fold an RFC 5545 line at 75 UTF-8 bytes without splitting multi-byte characters. */
export function foldIcsLine(line: string, maxBytes = 75): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= maxBytes) return line;

  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  let limit = maxBytes;

  for (const ch of line) {
    const chBytes = encoder.encode(ch).length;
    if (currentBytes + chBytes > limit && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
      limit = maxBytes - 1;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks.join("\r\n ");
}

function formatUtcIcs(unixSeconds: number): string {
  return new Date(unixSeconds * 1000)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

/** Build a single-event RFC 5545 .ics string for "Add to calendar". */
export function buildSingleEventIcs(cal: CalendarEvent): string {
  const dtstamp = formatUtcIcs(cal.createdAt > 0 ? cal.createdAt : Math.floor(Date.now() / 1000));
  const uid = `${cal.kind}-${cal.pubkey}-${cal.dTag}@chaupal`;

  let dtstartLine: string;
  let dtendLine: string;

  if (cal.kind === 31922) {
    const endExclusive = cal.end ?? addDaysToIsoDate(cal.start, 1);
    dtstartLine = `DTSTART;VALUE=DATE:${cal.start.replace(/-/g, "")}`;
    dtendLine = `DTEND;VALUE=DATE:${endExclusive.replace(/-/g, "")}`;
  } else {
    const startTs = Number(cal.start);
    const endTs = cal.end ? Number(cal.end) : startTs + 3600;
    dtstartLine = `DTSTART:${formatUtcIcs(startTs)}`;
    dtendLine = `DTEND:${formatUtcIcs(endTs)}`;
  }

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Chaupal//Campus Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${escapeIcsText(uid)}`,
    `DTSTAMP:${dtstamp}`,
    dtstartLine,
    dtendLine,
    `SUMMARY:${escapeIcsText(cal.title)}`,
    `SEQUENCE:${cal.createdAt}`,
  ];

  if (cal.description) {
    lines.push(`DESCRIPTION:${escapeIcsText(cal.description)}`);
  }
  if (cal.location) {
    lines.push(`LOCATION:${escapeIcsText(cal.location)}`);
  }

  lines.push("END:VEVENT", "END:VCALENDAR");
  return lines.map((line) => foldIcsLine(line)).join("\r\n") + "\r\n";
}

export function calendarFeedUrl(handle: string, origin = window.location.origin): string {
  return `${origin}/calendar/${encodeURIComponent(handle)}.ics`;
}
export type EventStatus = "Ended" | "Happening now" | "Today" | "Tomorrow";

/** Return the status label for an event at `now` (ms timestamp or Date), evaluated in IST. */
export function eventStatus(
  cal: CalendarEvent,
  now: Date | number = Date.now(),
): EventStatus | null {
  const nowSec =
    typeof now === "number" ? Math.floor(now / 1000) : Math.floor(now.getTime() / 1000);
  const todayIst = unixToIstInputs(nowSec).date;
  const tomorrowIst = addDaysToIsoDate(todayIst, 1);

  if (cal.kind === 31922) {
    // End date is exclusive for kind 31922: a fest ending on the 18th finishes when the 17th does.
    const endExclusive = cal.end ?? addDaysToIsoDate(cal.start, 1);
    if (todayIst >= endExclusive) return "Ended";
    if (todayIst >= cal.start) return "Happening now";
    if (cal.start === tomorrowIst) return "Tomorrow";
    return null;
  }

  const startTs = Number(cal.start);
  const endTs = cal.end ? Number(cal.end) : startTs + 3600;
  if (nowSec >= endTs) return "Ended";
  if (nowSec >= startTs) return "Happening now";

  const startIstDate = unixToIstInputs(startTs).date;
  if (startIstDate === todayIst) return "Today";
  if (startIstDate === tomorrowIst) return "Tomorrow";
  return null;
}
