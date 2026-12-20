import { describe, expect, it, vi } from "vitest";
import { eventStatus, type CalendarEvent } from "../src/lib/events";

function wholeDay(start: string, end?: string): CalendarEvent {
  return {
    id: "wd-1",
    pubkey: "a".repeat(64),
    createdAt: 1700000000,
    kind: 31922,
    dTag: "wd-1",
    title: "Thomso Fest",
    start,
    end,
    description: "",
    rawTags: [],
  };
}

function timed(startIso: string, endIso?: string): CalendarEvent {
  return {
    id: "t-1",
    pubkey: "b".repeat(64),
    createdAt: 1700000000,
    kind: 31923,
    dTag: "t-1",
    title: "Quiz Night",
    start: String(Math.floor(Date.parse(startIso) / 1000)),
    end: endIso ? String(Math.floor(Date.parse(endIso) / 1000)) : undefined,
    description: "",
    rawTags: [],
  };
}

describe("eventStatus in America/New_York", () => {
  it("uses India time even when the machine timezone is America/New_York", () => {
    vi.stubEnv("TZ", "America/New_York");
    // 2026-12-17T18:30:00Z is Dec 17 13:30 EST, but already Dec 18 00:00 IST.
    const now = Date.parse("2026-12-17T18:30:00Z");
    expect(new Date(now).getDate()).toBe(17);

    const timedEvent = timed("2026-12-18T10:00:00+05:30", "2026-12-18T12:00:00+05:30");
    expect(eventStatus(timedEvent, Date.parse("2026-12-17T18:29:00Z"))).toBe("Tomorrow");
    expect(eventStatus(timedEvent, now)).toBe("Today");

    const wholeDayEvent = wholeDay("2026-12-18", "2026-12-19");
    expect(eventStatus(wholeDayEvent, Date.parse("2026-12-17T18:29:00Z"))).toBe("Tomorrow");
    expect(eventStatus(wholeDayEvent, now)).toBe("Happening now");
  });
});
