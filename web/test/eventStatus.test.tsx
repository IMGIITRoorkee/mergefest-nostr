import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventCard } from "../src/components/EventCard";
import { eventStatus, istDateTimeToUnix, type CalendarEvent } from "../src/lib/events";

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

describe("eventStatus", () => {
  const nowIst = (date: string, time: string) => istDateTimeToUnix(date, time) * 1000;

  it("handles whole-day events with exclusive end date", () => {
    const fest = wholeDay("2026-12-16", "2026-12-18");
    expect(eventStatus(fest, nowIst("2026-12-14", "12:00"))).toBeNull();
    expect(eventStatus(fest, nowIst("2026-12-15", "23:59"))).toBe("Tomorrow");
    expect(eventStatus(fest, nowIst("2026-12-16", "00:00"))).toBe("Happening now");
    expect(eventStatus(fest, nowIst("2026-12-17", "23:59"))).toBe("Happening now");
    // End date 2026-12-18 is exclusive: finishes when the 17th ends.
    expect(eventStatus(fest, nowIst("2026-12-18", "00:00"))).toBe("Ended");
  });

  it("handles a single whole-day event with no end date", () => {
    const holiday = wholeDay("2026-12-25");
    expect(eventStatus(holiday, nowIst("2026-12-24", "10:00"))).toBe("Tomorrow");
    expect(eventStatus(holiday, nowIst("2026-12-25", "10:00"))).toBe("Happening now");
    expect(eventStatus(holiday, nowIst("2026-12-26", "00:00"))).toBe("Ended");
  });

  it("treats a timed event with no end as one hour long", () => {
    const quiz = timed("2026-12-17T10:00:00+05:30");
    expect(eventStatus(quiz, nowIst("2026-12-15", "09:00"))).toBeNull();
    expect(eventStatus(quiz, nowIst("2026-12-16", "20:00"))).toBe("Tomorrow");
    expect(eventStatus(quiz, nowIst("2026-12-17", "09:00"))).toBe("Today");
    expect(eventStatus(quiz, nowIst("2026-12-17", "10:30"))).toBe("Happening now");
    expect(eventStatus(quiz, nowIst("2026-12-17", "11:00"))).toBe("Ended");
  });

  it("marks an overnight event from yesterday as Happening now", () => {
    const hackathon = timed("2026-12-16T22:00:00+05:30", "2026-12-17T03:00:00+05:30");
    expect(eventStatus(hackathon, nowIst("2026-12-17", "01:30"))).toBe("Happening now");
    expect(eventStatus(hackathon, nowIst("2026-12-17", "03:00"))).toBe("Ended");
  });

  it("handles a multi-day timed event", () => {
    const conference = timed("2026-12-16T09:00:00+05:30", "2026-12-19T18:00:00+05:30");
    expect(eventStatus(conference, nowIst("2026-12-17", "12:00"))).toBe("Happening now");
    expect(eventStatus(conference, nowIst("2026-12-19", "17:59"))).toBe("Happening now");
    expect(eventStatus(conference, nowIst("2026-12-19", "18:00"))).toBe("Ended");
  });

  it("uses India time even when compared in UTC", () => {
    // 2026-12-17T18:30:00Z is already 2026-12-18 00:00 IST.
    const event = timed("2026-12-18T10:00:00+05:30", "2026-12-18T12:00:00+05:30");
    expect(eventStatus(event, Date.parse("2026-12-17T18:29:00Z"))).toBe("Tomorrow");
    expect(eventStatus(event, Date.parse("2026-12-17T18:30:00Z"))).toBe("Today");
  });
});

describe("EventCard status label updates", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("updates label automatically while the page stays open", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-17T10:00:00+05:30"));

    const event = timed("2026-12-17T10:01:00+05:30", "2026-12-17T10:02:00+05:30");
    render(<EventCard event={event} />);
    expect(screen.getByText("Today")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText("Happening now")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText("Ended")).toBeInTheDocument();
  });
});
