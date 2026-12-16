import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import type { Event } from "nostr-tools";
import { EventCard } from "../src/components/EventCard";
import {
  buildSingleEventIcs,
  formatEventSchedule,
  istDateTimeToUnix,
  parseCalendarEvent,
  upsertFeedItem,
} from "../src/lib/events";

function makeEvent(overrides: Partial<Event>): Event {
  return {
    id: "1".repeat(64),
    pubkey: "a".repeat(64),
    created_at: 1765000000,
    kind: 31923,
    tags: [],
    content: "",
    sig: "0".repeat(128),
    ...overrides,
  };
}

describe("NIP-52 calendar events", () => {
  it("parses both kinds and formats dates and times in India (IST)", () => {
    const startTs = istDateTimeToUnix("2026-12-18", "18:00");
    const timedRaw = makeEvent({
      kind: 31923,
      tags: [
        ["d", "quiz-1"],
        ["title", "General Quiz"],
        ["start", String(startTs)],
        ["location", "LHC"],
      ],
      content: "Teams of two.",
    });
    const wholeDayRaw = makeEvent({
      id: "2".repeat(64),
      kind: 31922,
      tags: [
        ["d", "fest-1"],
        ["title", "Neem Utsav"],
        ["start", "2026-12-20"],
        ["end", "2026-12-22"],
        ["location", "Neem Bhawan"],
      ],
    });

    const timed = parseCalendarEvent(timedRaw);
    expect(timed).not.toBeNull();
    const timedSchedule = formatEventSchedule(timed!);
    expect(timedSchedule.dateLabel).toMatch(/18 Dec,? 2026/);
    expect(timedSchedule.timeLabel.toLowerCase()).toContain("6:00 pm");

    const wholeDay = parseCalendarEvent(wholeDayRaw);
    expect(wholeDay).not.toBeNull();
    const wholeDaySchedule = formatEventSchedule(wholeDay!);
    expect(wholeDaySchedule.dateLabel).toMatch(/20 Dec,? 2026/);
    expect(wholeDaySchedule.dateLabel).toMatch(/21 Dec,? 2026/);
    expect(wholeDaySchedule.timeLabel).toBe("Whole day");
  });

  it("skips events with missing or broken start tags", () => {
    expect(
      parseCalendarEvent(
        makeEvent({
          kind: 31922,
          tags: [
            ["d", "x"],
            ["title", "No start"],
          ],
        }),
      ),
    ).toBeNull();
    expect(
      parseCalendarEvent(
        makeEvent({
          kind: 31922,
          tags: [
            ["d", "x"],
            ["title", "Bad date"],
            ["start", "2026-02-30"],
          ],
        }),
      ),
    ).toBeNull();
    expect(
      parseCalendarEvent(
        makeEvent({
          kind: 31923,
          tags: [
            ["d", "x"],
            ["title", "Bad ts"],
            ["start", "not-a-number"],
          ],
        }),
      ),
    ).toBeNull();
  });

  it("replaces an edited event instead of adding a second copy", () => {
    const v1 = makeEvent({
      id: "1".repeat(64),
      created_at: 100,
      kind: 31923,
      tags: [
        ["d", "quiz-friday"],
        ["title", "Quiz v1"],
        ["start", "1766061000"],
      ],
    });
    const v2 = makeEvent({
      id: "2".repeat(64),
      created_at: 200,
      kind: 31923,
      tags: [
        ["d", "quiz-friday"],
        ["title", "Quiz v2"],
        ["start", "1766061000"],
      ],
    });

    const list = upsertFeedItem(upsertFeedItem([], v1), v2);
    expect(list).toHaveLength(1);
    expect(parseCalendarEvent(list[0])?.title).toBe("Quiz v2");
  });

  it("escapes text and folds lines at 75 UTF-8 bytes for Hindi titles", () => {
    const hindiTitle =
      "à¤µà¤¾à¤°à¥à¤·à¤¿à¤• à¤¸à¤¾à¤‚à¤¸à¥à¤•à¥ƒà¤¤à¤¿à¤• à¤®à¤¹à¥‹à¤¤à¥à¤¸à¤µ à¤à¤µà¤‚ à¤ªà¥à¤°à¤¶à¥à¤¨à¥‹à¤¤à¥à¤¤à¤°à¥€ à¤ªà¥à¤°à¤¤à¤¿à¤¯à¥‹à¤—à¤¿à¤¤à¤¾ â€” à¤­à¤¾à¤°à¤¤à¥€à¤¯ à¤ªà¥à¤°à¥Œà¤¦à¥à¤¯à¥‹à¤—à¤¿à¤•à¥€ à¤¸à¤‚à¤¸à¥à¤¥à¤¾à¤¨ à¤°à¥à¤¡à¤¼à¤•à¥€";
    const parsed = parseCalendarEvent(
      makeEvent({
        kind: 31922,
        tags: [
          ["d", "hindi-fest"],
          ["title", hindiTitle],
          ["start", "2026-12-22"],
          ["location", "LHC, Hall 1; Ground"],
        ],
        content: "Line 1, with comma; and\nLine 2",
      }),
    )!;

    const ics = buildSingleEventIcs(parsed);
    const encoder = new TextEncoder();
    for (const rawLine of ics.split("\r\n")) {
      expect(encoder.encode(rawLine).length).toBeLessThanOrEqual(75);
    }

    const unfolded = ics.replace(/\r\n /g, "");
    expect(unfolded).toContain(`SUMMARY:${hindiTitle}`);
    expect(unfolded).toContain("LOCATION:LHC\\, Hall 1\\; Ground");
    expect(unfolded).toContain("DESCRIPTION:Line 1\\, with comma\\; and\\nLine 2");
    expect(unfolded).toContain("DTEND;VALUE=DATE:20261223");
  });

  it("renders event card with Add to calendar and Subscribe actions", () => {
    const startTs = istDateTimeToUnix("2026-12-18", "18:00");
    const parsed = parseCalendarEvent(
      makeEvent({
        kind: 31923,
        tags: [
          ["d", "friday-quiz"],
          ["title", "General Quiz"],
          ["start", String(startTs)],
          ["location", "LHC"],
        ],
      }),
    )!;

    render(
      <EventCard event={parsed} profile={{ name: "Quiz Club", createdAt: 1 }} handle="quizclub" />,
    );
    expect(screen.getByText("General Quiz")).toBeInTheDocument();
    expect(screen.getByText("LHC")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add to calendar" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Subscribe" })).toBeInTheDocument();
  });
});
