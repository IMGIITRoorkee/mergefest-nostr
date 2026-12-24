import { describe, expect, it, vi } from "vitest";
import { act, waitFor, fireEvent, render, screen } from "@testing-library/react";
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
  slugifyDTag,
} from "../src/lib/events";
import { newSecretKey } from "../src/lib/keys";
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
        secretKey={secretKey}
        connected={true}
        canCreateEvents={true}
        editingEvent={parsed}
      />,
    );
    await user.clear(screen.getByLabelText("Title"));
    await user.type(screen.getByLabelText("Title"), "Updated Quiz");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(relay.published).toHaveLength(1);
    const saved = relay.published[0];
    expect(saved.tags).toContainEqual(["title", "Updated Quiz"]);
    expect(saved.tags).toContainEqual(["d", "seeded-quiz"]);
    expect(saved.tags).toContainEqual(["t", "quiz"]);
    expect(saved.tags).toContainEqual(["start", String(startTs)]);
    expect(saved.tags).toContainEqual(["end", String(endTs)]);
  });

  describe("editing imported events", () => {
    const venues = [
      ["location", "Hall A"],
      ["location", "Hall B"],
    ];
    const quiz = makeEvent({
      tags: [
        ["d", "quiz"],
        ["title", "Quzi"],
        ["start", "1800000045"],
        ["end", "1800003645"],
        ["start_tzid", "Europe/Paris"],
        ["end_tzid", "Europe/Paris"],
        ...venues,
        ["r", "https://example.org/rules"],
      ],
    });
    const secretKey = newSecretKey();

    async function edit(event: Event, label: RegExp, value: string) {
      const relay = new FakeRelay();
      const view = render(
        <Composer
          relay={relay as unknown as Relay}
          secretKey={secretKey}
          connected
          canCreateEvents
          editingEvent={parseCalendarEvent(event)}
        />,
      );
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
      await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
      view.unmount();
      return relay.published[0];
    }

    it("preserves the schedule, venues and links through a title edit and a second edit", async () => {
      const renamed = await edit(quiz, /^Title$/, "Quiz");
      const updated = await edit(renamed, /Details/, "Bring a pen");
      expect(updated.content).toBe("Bring a pen");
      for (const event of [renamed, updated]) {
        expect(event.tags).toEqual([["d", "quiz"], ["title", "Quiz"], ...quiz.tags.slice(2)]);
        const calendar = parseCalendarEvent(event)!;
        expect(formatEventSchedule(calendar)).toEqual(
          formatEventSchedule(parseCalendarEvent(quiz)!),
        );
        expect(buildSingleEventIcs(calendar)).toContain("DTSTART:20270115T080045Z");
        expect(buildSingleEventIcs(calendar)).toContain("DTEND:20270115T090045Z");
      }
    });

    it.each([
      [/Start time/, "13:00", "start", "end", "1800003645"],
      [/End time/, "15:00", "end", "start", "1800000045"],
    ] as const)("changes only %s", async (label, time, changed, other, original) => {
      const saved = await edit(quiz, label, time);
      expect(saved.tags).toContainEqual([changed, String(istDateTimeToUnix("2027-01-15", time))]);
      expect(saved.tags).toContainEqual([other, original]);
      expect(saved.tags).toContainEqual([other + "_tzid", "Europe/Paris"]);
    });

    it("rejects a start after an unchanged end instead of moving the end overnight", async () => {
      expect(await edit(quiz, /Start time/, "15:00")).toBeUndefined();
    });

    it("removes the end zone when clearing the end", async () => {
      const saved = await edit(quiz, /End time/, "");
      expect(saved.tags.some(([key]) => key === "end" || key === "end_tzid")).toBe(false);
    });

    it("does not add a missing end or zone", async () => {
      const saved = await edit({ ...quiz, tags: quiz.tags.slice(0, 3) }, /Details/, "Quiz rules");
      expect(saved.tags).toEqual(quiz.tags.slice(0, 3));
    });

    it("keeps an explicit one-day exclusive end and all venues", async () => {
      const day = makeEvent({
        kind: 31922,
        tags: [
          ["d", "day"],
          ["title", "Quiz"],
          ["start", "2027-01-15"],
          ["end", "2027-01-16"],
          ...venues,
        ],
      });
      expect((await edit(day, /Details/, "Updated")).tags).toEqual(day.tags);
    });

    it("changes only the visible venue", async () => {
      const saved = await edit(quiz, /Place/, "Hall C");
      expect(saved.tags.filter(([key]) => key === "location")).toEqual([
        ["location", "Hall C"],
        venues[1],
      ]);
    });
  });

  it("locks the event form while it is saving and keeps the draft if the relay refuses", async () => {
    const user = userEvent.setup();
    let refuse!: (reason: Error) => void;
    let accept!: () => void;
    const publish = vi.fn<(event: Event) => Promise<void>>(
      () =>
        new Promise((resolve, reject) => {
          accept = resolve;
          refuse = reject;
        }),
    );
    render(
      <Composer
        relay={{ publish } as unknown as Relay}
        secretKey={newSecretKey()}
        connected
        canCreateEvents
        isClub
      />,
    );
    await user.click(screen.getByRole("button", { name: "Event" }));
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2027-01-04" } });
    await user.type(screen.getByLabelText("Title"), "Quiz");
    await user.click(screen.getByRole("button", { name: "Publish event" }));

    const fields = [
      /^Title$/,
      /^Date$/,
      /Start time/,
      /End date/,
      /End time/,
      /Places/,
      /^Place$/,
      /Details/,
    ];
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    for (const field of fields) expect(screen.getByLabelText(field)).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Whole day" })).toBeDisabled();
    await user.type(screen.getByLabelText("Title"), " in Hall B");
    expect(screen.getByLabelText("Title")).toHaveValue("Quiz");

    refuse(new Error("relay is full"));
    expect(await screen.findByText("relay is full")).toBeInTheDocument();
    for (const field of fields)
      expect(screen.getByLabelText(field)).not.toHaveAttribute("readonly");
    await user.type(screen.getByLabelText("Title"), " in Hall B");
    await user.click(screen.getByRole("button", { name: "Publish event" }));
    accept();
    expect(await screen.findByLabelText("New post")).toBeInTheDocument();
    expect(publish.mock.calls[1][0].tags).toContainEqual(["title", "Quiz in Hall B"]);
  });

  it("doesn't let an edit be cancelled while it is saving", async () => {
    const user = userEvent.setup();
    const relay = new FakeRelay();
    relay.answer = "hang";
    const editingEvent = parseCalendarEvent(
      makeEvent({
        tags: [
          ["d", "quiz"],
          ["title", "Quiz"],
          ["start", String(istDateTimeToUnix("2026-12-18", "18:00"))],
        ],
      }),
    );
    render(
      <Composer
        relay={relay as unknown as Relay}
        secretKey={newSecretKey()}
        connected
        canCreateEvents
        editingEvent={editingEvent}
        onCancelEdit={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(screen.getByLabelText("Title")).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  });

  it("keeps another event's edit open when an earlier save finishes", async () => {
    const user = userEvent.setup();
    let accept!: () => void;
    const relay = {
      publish: () => new Promise<void>((resolve) => (accept = resolve)),
    } as unknown as Relay;
    const secretKey = newSecretKey();
    const onCancelEdit = vi.fn();
    const composerFor = (name: string) => {
      const event = parseCalendarEvent(
        makeEvent({
          tags: [
            ["d", name],
            ["title", name],
            ["start", String(istDateTimeToUnix("2026-12-18", "18:00"))],
          ],
        }),
      );
      return (
        <Composer
          key={name}
          relay={relay}
          secretKey={secretKey}
          connected
          canCreateEvents
          editingEvent={event}
          onCancelEdit={onCancelEdit}
        />
      );
    };
    const { rerender } = render(composerFor("Quiz"));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    rerender(composerFor("Workshop"));
    await user.type(screen.getByLabelText("Title"), " in Hall B");

    await act(async () => accept());
    expect(onCancelEdit).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Title")).toHaveValue("Workshop in Hall B");

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await act(async () => accept());
    expect(onCancelEdit).toHaveBeenCalledOnce();
  });

  it("disables event publishing while offline", async () => {
    const user = userEvent.setup();
    const relay = new FakeRelay();
    const secretKey = newSecretKey();

    const { rerender } = render(
      <Composer
        relay={relay as unknown as Relay}
        secretKey={secretKey}
        connected={true}
        canCreateEvents={true}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Event" }));
    await user.type(screen.getByLabelText("Title"), "Hackathon");

    rerender(
      <Composer
        relay={relay as unknown as Relay}
        secretKey={secretKey}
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

  it.each([
    ["General Quiz", "General Quiz"],
    ["संगीत", "नाटक"],
    ["Good", "Good!"],
  ])("generates different IDs for %s and %s", (a, b) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1797501600000);

    try {
      const first = slugifyDTag(a);
      const second = slugifyDTag(b);

      expect(first).not.toBe(second);
    } finally {
      clock.mockRestore();
    }
  });
  it.each([
    ["Set time", 31923],
    ["Whole day", 31922],
  ])("publishes two %s events in the same second", async (mode, kind) => {
    const user = userEvent.setup();
    const relay = new FakeRelay();
    const secretKey = newSecretKey();

    const clock = vi.spyOn(Date, "now").mockReturnValue(1797501600000);

    try {
      async function publishEvent(title: string) {
        const { unmount } = render(
          <Composer
            relay={relay as unknown as Relay}
            secretKey={secretKey}
            connected={true}
            canCreateEvents={true}
          />,
        );

        await user.click(screen.getByRole("button", { name: "Event" }));

        await user.click(screen.getByRole("button", { name: String(mode) }));

        await user.type(screen.getByLabelText("Title"), title);

        fireEvent.change(screen.getByLabelText("Date"), {
          target: { value: "2026-12-25" },
        });

        if (mode === "Set time") {
          fireEvent.change(screen.getByLabelText("Start time (IST)"), {
            target: { value: "10:00" },
          });
        }

        const previousCount = relay.published.length;

        await user.click(screen.getByRole("button", { name: "Publish event" }));

        await waitFor(() => {
          expect(relay.published).toHaveLength(previousCount + 1);
        });

        unmount();
      }

      await publishEvent("संगीत");
      await publishEvent("नाटक");

      expect(relay.published).toHaveLength(2);

      const first = relay.published[0];
      const second = relay.published[1];

      expect(first.kind).toBe(kind);
      expect(second.kind).toBe(kind);
      expect(first.pubkey).toBe(second.pubkey);
      expect(first.created_at).toBe(second.created_at);

      const firstDTag = first.tags.find((tag) => tag[0] === "d")?.[1];
      const secondDTag = second.tags.find((tag) => tag[0] === "d")?.[1];

      expect(firstDTag).toBeTruthy();
      expect(secondDTag).toBeTruthy();
      expect(firstDTag).not.toBe(secondDTag);

      const feed = upsertFeedItem(upsertFeedItem([], first), second);

      expect(feed).toHaveLength(2);
      const firstIcs = buildSingleEventIcs(parseCalendarEvent(first)!);
      const secondIcs = buildSingleEventIcs(parseCalendarEvent(second)!);

      const firstUid = firstIcs
        .replace(/\r\n /g, "")
        .split("\r\n")
        .find((line) => line.startsWith("UID:"));

      const secondUid = secondIcs
        .replace(/\r\n /g, "")
        .split("\r\n")
        .find((line) => line.startsWith("UID:"));

      expect(firstUid).toBeDefined();
      expect(secondUid).toBeDefined();
      expect(firstUid).not.toBe(secondUid);
      clock.mockReturnValue(1797501601000);

      const { unmount } = render(
        <Composer
          relay={relay as unknown as Relay}
          secretKey={secretKey}
          connected={true}
          canCreateEvents={true}
          editingEvent={parseCalendarEvent(first)!}
        />,
      );

      await user.clear(screen.getByLabelText("Title"));
      await user.type(screen.getByLabelText("Title"), "Updated Event");

      fireEvent.change(screen.getByLabelText("Date"), {
        target: { value: "2026-12-26" },
      });

      await user.click(screen.getByRole("button", { name: "Save changes" }));

      await waitFor(() => {
        expect(relay.published).toHaveLength(3);
      });

      unmount();

      const edited = relay.published[2];

      expect(edited.tags).toContainEqual(["d", firstDTag]);
      expect(edited.tags).toContainEqual(["title", "Updated Event"]);

      const updatedFeed = upsertFeedItem(feed, edited);

      expect(updatedFeed).toHaveLength(2);
      expect(updatedFeed.map((item) => item.id)).toContain(second.id);
      expect(updatedFeed.map((item) => item.id)).toContain(edited.id);

      const editedUid = buildSingleEventIcs(parseCalendarEvent(edited)!)
        .replace(/\r\n /g, "")
        .split("\r\n")
        .find((line) => line.startsWith("UID:"));

      expect(editedUid).toBe(firstUid);
    } finally {
      clock.mockRestore();
    }
  });
});
