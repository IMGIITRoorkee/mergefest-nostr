import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { finalizeEvent, type Event, type Relay } from "nostr-tools";
import {
  BOOKMARK_LIST_KIND,
  bookmarkRefForCalendarEvent,
  bookmarkRefForEvent,
  buildSignedBookmarkList,
  buildUpdatedBookmarkListTemplate,
  parseBookmarkList,
  resolveBookmarkedItems,
  selectNewestBookmarkList,
} from "../src/lib/bookmarks";
import { parseCalendarEvent } from "../src/lib/events";
import { newSecretKey, publicKeyOf } from "../src/lib/keys";
import { Feed } from "../src/components/Feed";
import { FakeRelay } from "./fakeRelay";

const NOW = 1765000000;

beforeEach(() => {
  vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 500 } }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function makePost(id: string, content: string, createdAt: number, pubkey = "a".repeat(64)): Event {
  return {
    id,
    pubkey,
    created_at: createdAt,
    kind: 1,
    tags: [],
    content,
    sig: "",
  };
}

function makeCalendarEvent(
  id: string,
  dTag: string,
  title: string,
  createdAt: number,
  pubkey = "b".repeat(64),
): Event {
  return {
    id,
    pubkey,
    created_at: createdAt,
    kind: 31922,
    tags: [
      ["d", dTag],
      ["title", title],
      ["start", "2026-12-25"],
    ],
    content: `${title}\nDetails`,
    sig: "",
  };
}

function connectedRelay() {
  const relay = new FakeRelay();
  relay.connected = true;
  return relay;
}

function sendFeedEvents(relay: FakeRelay, events: Event[]) {
  const sub = [...relay.subscriptions]
    .reverse()
    .find((s) => !s.closed && s.filters.some((f) => f.kinds?.includes(1)))!;
  if (!sub) return;
  act(() => {
    events.forEach((ev) => sub.onevent(ev));
    sub.oneose();
  });
}

function sendBookmarkEvents(relay: FakeRelay, events: Event[]) {
  let sub = [...relay.subscriptions]
    .reverse()
    .find((s) => !s.closed && s.filters.some((f) => f.kinds?.includes(BOOKMARK_LIST_KIND)));
  if (!sub) {
    sendFeedEvents(relay, []);
    sub = [...relay.subscriptions]
      .reverse()
      .find((s) => !s.closed && s.filters.some((f) => f.kinds?.includes(BOOKMARK_LIST_KIND)))!;
  }
  if (!sub) return;
  act(() => {
    events.forEach((ev) => sub.onevent(ev));
    sub.oneose();
  });
}

describe("NIP-51 kind: 10003 bookmark helpers", () => {
  it("builds and updates kind: 10003 lists while preserving existing non-bookmark tags", () => {
    const sk = newSecretKey();
    const pk = publicKeyOf(sk);
    const existingList = finalizeEvent(
      {
        kind: BOOKMARK_LIST_KIND,
        created_at: NOW,
        tags: [
          ["title", "Campus Saved"],
          ["t", "placements"],
          ["e", "post-1"],
        ],
        content: "",
      },
      sk,
    );

    const added = buildUpdatedBookmarkListTemplate(
      existingList,
      { type: "a", address: `31922:${pk}:hackathon-2026` },
      NOW,
    );
    expect(added.kind).toBe(BOOKMARK_LIST_KIND);
    expect(added.created_at).toBe(NOW + 1);
    expect(added.tags).toEqual([
      ["title", "Campus Saved"],
      ["t", "placements"],
      ["e", "post-1"],
      ["a", `31922:${pk}:hackathon-2026`],
    ]);

    const addedEvent = finalizeEvent(added, sk);
    const removed = buildUpdatedBookmarkListTemplate(addedEvent, { type: "e", id: "post-1" }, NOW);
    expect(removed.created_at).toBe(NOW + 2);
    expect(removed.tags).toEqual([
      ["title", "Campus Saved"],
      ["t", "placements"],
      ["a", `31922:${pk}:hackathon-2026`],
    ]);
  });

  it("resolves multiple kind: 10003 events by newest created_at, tie-broken by lowest id", () => {
    const pubkey = "c".repeat(64);
    const older: Event = {
      id: "0001",
      pubkey,
      created_at: 100,
      kind: BOOKMARK_LIST_KIND,
      tags: [["e", "old-post"]],
      content: "",
      sig: "",
    };
    const newerHighId: Event = {
      id: "ffff",
      pubkey,
      created_at: 200,
      kind: BOOKMARK_LIST_KIND,
      tags: [["e", "tie-loser"]],
      content: "",
      sig: "",
    };
    const newerLowId: Event = {
      id: "0002",
      pubkey,
      created_at: 200,
      kind: BOOKMARK_LIST_KIND,
      tags: [["e", "tie-winner"]],
      content: "",
      sig: "",
    };

    const winner = selectNewestBookmarkList([older, newerHighId, newerLowId], pubkey);
    expect(winner?.id).toBe("0002");
    expect(parseBookmarkList(winner).refs).toEqual([{ type: "e", id: "tie-winner" }]);
  });

  it("deduplicates duplicate tags and skips missing/deleted events cleanly", () => {
    const sk = newSecretKey();
    const post1 = makePost("post-1", "Placement schedule", NOW);
    const cal1 = makeCalendarEvent("cal-1", "fest-2026", "Thomso", NOW + 10);
    const parsedCal = parseCalendarEvent(cal1)!;

    const list = finalizeEvent(
      {
        kind: BOOKMARK_LIST_KIND,
        created_at: NOW + 20,
        tags: [
          ["e", "post-1"],
          ["e", "deleted-post"],
          ["e", "post-1"],
          ["a", (bookmarkRefForCalendarEvent(parsedCal) as { type: "a"; address: string }).address],
          ["a", (bookmarkRefForCalendarEvent(parsedCal) as { type: "a"; address: string }).address],
        ],
        content: "",
      },
      sk,
    );

    const resolved = resolveBookmarkedItems([post1, cal1], list);
    expect(resolved.map((e) => e.id)).toEqual(["cal-1", "post-1"]);
  });
});

describe("Bookmark UI and Bookmarks tab in Feed", () => {
  it("hides Bookmark buttons and Bookmarks tab from signed-out visitors", () => {
    const relay = connectedRelay();
    render(<Feed relay={relay as unknown as Relay} handles={new Map()} />);
    sendFeedEvents(relay, [
      makePost("post-1", "Hello campus", NOW),
      makeCalendarEvent("cal-1", "quiz-1", "General Quiz", NOW - 10),
    ]);

    expect(screen.queryByRole("button", { name: /bookmark/i })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Bookmarks" })).toBeNull();
  });

  it("toggles bookmarks on posts and calendar events, publishes kind: 10003, and updates Bookmarks view immediately", async () => {
    const relay = connectedRelay();
    const sk = newSecretKey();
    const pk = publicKeyOf(sk);
    const post1 = makePost("post-1", "Placement schedule", NOW);
    const cal1 = makeCalendarEvent("cal-1", "hackathon-1", "MergeFest Hackathon", NOW - 5);

    const existingList = finalizeEvent(
      {
        kind: BOOKMARK_LIST_KIND,
        created_at: NOW - 100,
        tags: [["t", "keep-this-tag"]],
        content: "",
      },
      sk,
    );

    render(
      <Feed
        relay={relay as unknown as Relay}
        handles={new Map()}
        secretKey={sk}
        currentPubkey={pk}
      />,
    );

    sendFeedEvents(relay, [post1, cal1]);
    sendBookmarkEvents(relay, [existingList]);

    const bookmarkButtons = screen.getAllByRole("button", { name: "Bookmark" });
    expect(bookmarkButtons).toHaveLength(2);

    await act(async () => {
      fireEvent.click(bookmarkButtons[0]);
    });
    expect(relay.published).toHaveLength(1);
    expect(relay.published[0].kind).toBe(BOOKMARK_LIST_KIND);
    expect(relay.published[0].tags).toEqual([
      ["t", "keep-this-tag"],
      ["e", "post-1"],
    ]);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Bookmark" }));
    });
    expect(relay.published).toHaveLength(2);
    expect(relay.published[1].tags).toEqual([
      ["t", "keep-this-tag"],
      ["e", "post-1"],
      ["a", `31922:${cal1.pubkey}:hackathon-1`],
    ]);

    fireEvent.click(screen.getByRole("tab", { name: "Bookmarks" }));
    expect(screen.getByText("MergeFest Hackathon")).toBeTruthy();
    expect(screen.getByText("Placement schedule")).toBeTruthy();

    const removeButtons = screen.getAllByRole("button", { name: "Remove bookmark" });
    expect(removeButtons).toHaveLength(2);
    await act(async () => {
      fireEvent.click(removeButtons[0]);
    });

    expect(screen.queryByText("MergeFest Hackathon")).toBeNull();
    expect(screen.getByText("Placement schedule")).toBeTruthy();
  });

  it("fetches bookmarked posts/events from the relay after reload when not in initial feed page", () => {
    const relay = connectedRelay();
    const sk = newSecretKey();
    const pk = publicKeyOf(sk);
    const oldPost = makePost("old-bookmarked-post", "Saved older notice", NOW - 99999);
    const oldEvent = makeCalendarEvent(
      "old-bookmarked-cal",
      "convocation",
      "Convocation",
      NOW - 88888,
    );

    const savedList = buildSignedBookmarkList(null, bookmarkRefForEvent(oldPost), sk, NOW - 50);
    const savedList2 = buildSignedBookmarkList(
      savedList,
      bookmarkRefForCalendarEvent(parseCalendarEvent(oldEvent)!),
      sk,
      NOW - 40,
    );

    render(
      <Feed
        relay={relay as unknown as Relay}
        handles={new Map()}
        secretKey={sk}
        currentPubkey={pk}
      />,
    );

    sendFeedEvents(relay, [makePost("recent-post", "Recent post", NOW)]);
    sendBookmarkEvents(relay, [savedList2]);

    fireEvent.click(screen.getByRole("tab", { name: "Bookmarks" }));

    const fetchSub = [...relay.subscriptions]
      .reverse()
      .find((s) => !s.closed && s.filters.some((f) => f.ids?.includes("old-bookmarked-post")))!;
    expect(fetchSub).toBeTruthy();

    act(() => {
      fetchSub.onevent(oldPost);
      fetchSub.onevent(oldEvent);
      fetchSub.oneose();
    });

    expect(screen.getByText("Convocation")).toBeTruthy();
    expect(screen.getByText("Saved older notice")).toBeTruthy();
  });

  describe("calendar addresses", () => {
    const sk = newSecretKey();
    const wholeDay = makeCalendarEvent("c1", "fest:day1", "Campus festival", NOW);
    const timed: Event = {
      ...makeCalendarEvent("c2", "talk", "Evening talk", NOW),
      kind: 31923,
      tags: [
        ["d", "talk"],
        ["title", "Evening talk"],
        ["start", String(NOW)],
      ],
    };
    const standard = `31922:${wholeDay.pubkey}:fest:day1`;
    const old = `${wholeDay.pubkey}:31922:fest:day1`;
    const savedList = (...addresses: string[]) =>
      finalizeEvent(
        {
          kind: BOOKMARK_LIST_KIND,
          created_at: NOW,
          tags: addresses.map((a) => ["a", a]),
          content: "",
        },
        sk,
      );

    it("puts the kind first for whole-day and timed events", () => {
      for (const [event, address] of [
        [wholeDay, standard],
        [timed, `31923:${timed.pubkey}:talk`],
      ] as const) {
        expect(bookmarkRefForEvent(event)).toEqual({ type: "a", address });
        expect(bookmarkRefForCalendarEvent(parseCalendarEvent(event)!)).toEqual({
          type: "a",
          address,
        });
        expect(resolveBookmarkedItems([event], savedList(address))).toEqual([event]);
      }
    });

    it("still reads bookmarks saved with the author first", () => {
      expect(resolveBookmarkedItems([wholeDay], savedList(old))).toEqual([wholeDay]);
      expect(resolveBookmarkedItems([wholeDay], savedList(old, standard))).toEqual([wholeDay]);
      expect(parseBookmarkList(savedList(old, standard)).refs).toHaveLength(1);
    });

    it("removes both forms at once and saves old ones in the standard form", () => {
      const target = bookmarkRefForEvent(wholeDay);
      const both = savedList(old, standard);
      expect(buildUpdatedBookmarkListTemplate(both, target, NOW).tags).toEqual([]);
      expect(
        buildUpdatedBookmarkListTemplate(savedList(old), { type: "e", id: "post-1" }, NOW).tags,
      ).toEqual([
        ["a", standard],
        ["e", "post-1"],
      ]);
    });

    it("leaves addresses of other kinds as they are", () => {
      const article = `30023:${wholeDay.pubkey}:my-article`;
      expect(parseBookmarkList(savedList(article)).refs).toEqual([{ type: "a", address: article }]);
    });

    it("asks the relay for the event, whichever form was saved", () => {
      for (const address of [standard, old]) {
        const relay = connectedRelay();
        const { unmount } = render(
          <Feed
            relay={relay as unknown as Relay}
            handles={new Map()}
            secretKey={sk}
            currentPubkey={publicKeyOf(sk)}
          />,
        );
        sendFeedEvents(relay, [makePost("recent-post", "Recent post", NOW)]);
        sendBookmarkEvents(relay, [savedList(address)]);
        fireEvent.click(screen.getByRole("tab", { name: "Bookmarks" }));
        const lookup = relay.subscriptions.find((s) =>
          s.filters.some((f) => f["#d"]?.includes("fest:day1")),
        )!;
        expect(lookup.filters).toEqual([
          { kinds: [31922], authors: [wholeDay.pubkey], "#d": ["fest:day1"] },
        ]);
        act(() => {
          lookup.onevent(wholeDay);
          lookup.oneose();
        });
        expect(screen.getByText("Campus festival")).toBeTruthy();
        unmount();
      }
    });
  });

  it("shows public relay notice on Bookmarks tab", () => {
    const relay = new FakeRelay();
    const sk = newSecretKey();
    const pk = publicKeyOf(sk);
    const post = makePost("post-1", "Saved campus post", NOW);
    const list = buildSignedBookmarkList(null, bookmarkRefForEvent(post), sk, NOW);
    render(
      <Feed
        relay={relay as unknown as Relay}
        handles={new Map()}
        secretKey={sk}
        currentPubkey={pk}
      />,
    );
    sendFeedEvents(relay, [post]);
    sendBookmarkEvents(relay, []);
    fireEvent.click(screen.getByRole("tab", { name: "Bookmarks" }));
    expect(screen.getByText(/Bookmarks are saved as public relay events/i)).toBeTruthy();
    expect(screen.getByText(/No bookmarked posts or events yet/i)).toBeTruthy();
    sendBookmarkEvents(relay, [list]);
    expect(screen.getByText(/Bookmarks are saved as public relay events/i)).toBeTruthy();
    expect(screen.getByText("Saved campus post")).toBeTruthy();
  });
});
