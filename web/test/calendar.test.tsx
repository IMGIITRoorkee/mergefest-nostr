import { describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Event, Relay } from "nostr-tools";
import { Composer } from "../src/components/Composer";
import { EventCard } from "../src/components/EventCard";
import {
  buildSingleEventIcs,
  formatEventSchedule,
  istDateTimeToUnix,
  parseCalendarEvent,
  upsertFeedItem,
} from "../src/lib/events";
import { newSecretKey, publicKeyOf } from "../src/lib/keys";
import { storedKeySigner } from "../src/lib/signer";
import { FakeRelay } from "./fakeRelay";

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

  it("skips events with missing, broken, or out-of-range start or end tags", () => {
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
    expect(
      parseCalendarEvent(
        makeEvent({
          kind: 31923,
          tags: [
            ["d", "x"],
            ["title", "Out of range start ts"],
            ["start", "999999999999"],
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
            ["title", "Out of range start date"],
            ["start", "9999-12-31"],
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
            ["title", "Out of range end ts"],
            ["start", "1766061000"],
            ["end", "999999999999"],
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
            ["title", "Out of range end date"],
            ["start", "2026-12-20"],
            ["end", "9999-12-31"],
          ],
        }),
      ),
    ).toBeNull();
  });

  it("preserves hidden tags and multi-day durations (>24h) when editing an event", async () => {
    const user = userEvent.setup();
    const relay = new FakeRelay();
    const secretKey = newSecretKey();
    const startTs = istDateTimeToUnix("2026-12-18", "10:00");
    // 36 hours later: 2026-12-19 22:00 IST
    const endTs = istDateTimeToUnix("2026-12-19", "22:00");

    const parsed = parseCalendarEvent(
      makeEvent({
        kind: 31923,
        tags: [
          ["d", "seeded-quiz"],
          ["title", "General Quiz"],
          ["start", String(startTs)],
          ["end", String(endTs)],
          ["location", "LHC"],
          ["t", "quiz"],
        ],
        content: "Annual quiz competition.",
      }),
    )!;

    render(
      <Composer
        relay={relay as unknown as Relay}
        signer={storedKeySigner(secretKey)}
        pubkey={publicKeyOf(secretKey)}
        connected={true}
        canCreateEvents={true}
        editingEvent={parsed}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(relay.published).toHaveLength(1));
    const saved = relay.published[0];
    expect(saved.tags).toContainEqual(["t", "quiz"]);
    expect(saved.tags).toContainEqual(["start", String(startTs)]);
    expect(saved.tags).toContainEqual(["end", String(endTs)]);
  });

  it("disables event publishing while offline", async () => {
    const user = userEvent.setup();
    const relay = new FakeRelay();
    const secretKey = newSecretKey();

    const { rerender } = render(
      <Composer
        relay={relay as unknown as Relay}
        signer={storedKeySigner(secretKey)}
        pubkey={publicKeyOf(secretKey)}
        connected={true}
        canCreateEvents={true}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Event" }));
    await user.type(screen.getByLabelText("Title"), "Hackathon");

    rerender(
      <Composer
        relay={relay as unknown as Relay}
        signer={storedKeySigner(secretKey)}
        pubkey={publicKeyOf(secretKey)}
        connected={false}
        canCreateEvents={true}
      />,
    );

    expect(screen.getByRole("button", { name: "Publish event" })).toBeDisabled();
    expect(screen.getByText(/You're offline/)).toBeInTheDocument();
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
      "\u0935\u093e\u0930\u094d\u0937\u093f\u0915 \u0938\u093e\u0902\u0938\u094d\u0915\u0943\u0924\u093f\u0915 \u092e\u0939\u094b\u0924\u094d\u0938\u0935 \u090f\u0935\u0902 \u092a\u094d\u0930\u0936\u094d\u0928\u094b\u0924\u094d\u0924\u0930\u0940 \u092a\u094d\u0930\u0924\u093f\u092f\u094b\u0917\u093f\u0924\u093e \u2014 \u092d\u093e\u0930\u0924\u0940\u092f \u092a\u094d\u0930\u094c\u0926\u094d\u092f\u094b\u0917\u093f\u0915\u0940 \u0938\u0902\u0938\u094d\u0925\u093e\u0928 \u0930\u0941\u0921\u093c\u0915\u0940";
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
