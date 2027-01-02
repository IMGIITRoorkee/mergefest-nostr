import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import App from "../src/App";
import { EventCard } from "../src/components/EventCard";
import { generateSecretKey } from "nostr-tools";
import { decodePublicKey, encodePublicKey, saveSecretKey } from "../src/lib/keys";
import { FakeRelay } from "./fakeRelay";

vi.mock("nostr-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("nostr-tools")>()),
  Relay: (await import("./fakeRelay")).FakeRelay,
}));

const QUIZ = "a".repeat(64);
const ANON = "b".repeat(64);

beforeEach(() => {
  FakeRelay.all = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
    if (url.endsWith("/api/members"))
      return Response.json({ members: [{ handle: "quizclub", pubkey: QUIZ, role: "club" }] });
    if (url.endsWith("/.well-known/nostr.json"))
      return Response.json({ names: { quizclub: QUIZ } });
    return new Response(null, { status: 404 });
  });
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

async function open(search = "") {
  window.history.replaceState(null, "", "/" + search);
  render(<App />);
  await act(async () => {});
}

const connect = () => act(async () => FakeRelay.latest.succeed());

describe("Author profile and posts (#140)", () => {
  it("decodes valid npub and hex keys and rejects malformed keys", () => {
    const npub = encodePublicKey(QUIZ);
    expect(decodePublicKey(npub)).toBe(QUIZ);
    expect(decodePublicKey(npub.toUpperCase())).toBe(QUIZ);
    expect(decodePublicKey(QUIZ)).toBe(QUIZ);
    expect(decodePublicKey("npub1notavalidkey")).toBeNull();
    expect(decodePublicKey("")).toBeNull();
  });

  it("opens a member profile and posts when clicking their name or @handle on a post", async () => {
    await open();
    await connect();

    const feedSub = FakeRelay.latest.subscriptions.find(
      (s) => !s.closed && s.filters[0].kinds?.includes(1),
    )!;
    const now = Math.floor(Date.now() / 1000);
    act(() => {
      feedSub.onevent({
        id: "post-1",
        pubkey: QUIZ,
        created_at: now,
        kind: 1,
        tags: [],
        content: "Annual campus quiz this Friday!",
        sig: "",
      });
      feedSub.oneose();
    });

    fireEvent.click(screen.getAllByRole("link", { name: /@quizclub/i })[0]);
    expect(window.location.search).toBe("?handle=quizclub");

    const profileSub = FakeRelay.latest.subscriptions
      .filter(
        (s) => !s.closed && s.filters[0].kinds?.includes(0) && s.filters[0].authors?.[0] === QUIZ,
      )
      .at(-1)!;
    const authorFeedSub = FakeRelay.latest.subscriptions
      .filter(
        (s) => !s.closed && s.filters[0].kinds?.includes(1) && s.filters[0].authors?.[0] === QUIZ,
      )
      .at(-1)!;

    act(() => {
      profileSub.onevent({
        id: "profile-1",
        pubkey: QUIZ,
        created_at: now,
        kind: 0,
        tags: [],
        content: JSON.stringify({
          name: "IITR Quiz Club",
          about: "Weekly trivia and open quizzes on campus.",
          picture: "https://example.com",
        }),
        sig: "",
      });
      authorFeedSub.onevent({
        id: "post-1",
        pubkey: QUIZ,
        created_at: now,
        kind: 1,
        tags: [],
        content: "Annual campus quiz this Friday!",
        sig: "",
      });
      authorFeedSub.oneose();
    });

    expect(screen.getByText("IITR Quiz Club")).toBeInTheDocument();
    expect(screen.getByText("Weekly trivia and open quizzes on campus.")).toBeInTheDocument();
    expect(screen.getByText(encodePublicKey(QUIZ))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy npub" })).toBeInTheDocument();
    expect(screen.getAllByText("Annual campus quiz this Friday!").length).toBeGreaterThan(0);
  });

  it("opens an author profile via ?author=<npub> and includes their calendar events", async () => {
    const npub = encodePublicKey(ANON);
    await open(`?author=${npub}`);
    await connect();

    const now = Math.floor(Date.now() / 1000);
    const profileSub = FakeRelay.latest.subscriptions.find(
      (s) => !s.closed && s.filters[0].kinds?.includes(0) && s.filters[0].authors?.[0] === ANON,
    )!;
    const authorFeedSub = FakeRelay.latest.subscriptions
      .filter(
        (s) => !s.closed && s.filters[0].kinds?.includes(1) && s.filters[0].authors?.[0] === ANON,
      )
      .at(-1)!;

    act(() => {
      profileSub.onevent({
        id: "profile-anon",
        pubkey: ANON,
        created_at: now,
        kind: 0,
        tags: [],
        content: JSON.stringify({ name: "Robotics Lead", about: "Building autonomous bots" }),
        sig: "",
      });
      authorFeedSub.onevent({
        id: "event-1",
        pubkey: ANON,
        created_at: now,
        kind: 31923,
        tags: [
          ["d", "bot-workshop"],
          ["title", "Line Follower Workshop"],
          ["start", String(now + 3600)],
          ["end", String(now + 7200)],
          ["location", "LHC 101"],
        ],
        content: "Bring your laptops.",
        sig: "",
      });
      authorFeedSub.oneose();
    });

    expect(screen.getAllByText("Robotics Lead").length).toBeGreaterThan(0);
    expect(screen.getByText("Building autonomous bots")).toBeInTheDocument();
    expect(screen.getByText("Line Follower Workshop")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("link", { name: "Back to feed" }));
    expect(window.location.search).toBe("");
  });

  it("shows clear not-found states for unknown handles and malformed npubs", async () => {
    await open("?handle=doesnotexist");
    expect(screen.getByText("No such member.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to feed" })).toBeInTheDocument();

    window.history.replaceState(null, "", "/?author=npub1invalidkey");
    fireEvent(window, new PopStateEvent("popstate"));
    expect(screen.getByText("Unknown or invalid author key.")).toBeInTheDocument();
  });

  it("links author avatar and name to ?author=<npub> on EventCard when author has no handle", () => {
    const now = Math.floor(Date.now() / 1000);
    render(
      <EventCard
        event={{
          id: "ev-1",
          pubkey: ANON,
          createdAt: now,
          kind: 31923,
          dTag: "talk-1",
          title: "Guest Lecture",
          start: String(now + 3600),
          end: String(now + 7200),
          description: "",
          rawTags: [],
        }}
        profile={{ name: "Dr. Sharma", createdAt: now }}
      />,
    );
    const links = screen.getAllByRole("link", { name: /Dr\. Sharma/i });
    expect(links).toHaveLength(1);
    for (const link of links)
      expect(link).toHaveAttribute("href", `/?author=${encodePublicKey(ANON)}`);
  });

  it("links author on long notices and polls", async () => {
    await open();
    await connect();

    const feedSub = FakeRelay.latest.subscriptions.find(
      (s) => !s.closed && s.filters[0].kinds?.includes(1),
    )!;
    const now = Math.floor(Date.now() / 1000);
    act(() => {
      feedSub.onevent({
        id: "notice-1",
        pubkey: QUIZ,
        created_at: now,
        kind: 30023,
        tags: [
          ["d", "exam-notice"],
          ["title", "Midsem Schedule"],
          ["published_at", String(now)],
        ],
        content: "Detailed schedule for midsem exams.",
        sig: "",
      });
      feedSub.onevent({
        id: "poll-1",
        pubkey: ANON,
        created_at: now - 1,
        kind: 1068,
        tags: [
          ["option", "a", "Yes"],
          ["option", "b", "No"],
          ["endsAt", String(now + 3600)],
        ],
        content: "Extend library hours?",
        sig: "",
      });
      feedSub.oneose();
    });

    const quizLinks = await screen.findAllByRole("link", { name: /@quizclub/i });
    expect(quizLinks).toHaveLength(1);
    expect(quizLinks[0]).toHaveAttribute("href", "/?handle=quizclub");

    const anonLinks = screen.getAllByRole("link", {
      name: new RegExp(encodePublicKey(ANON).slice(0, 8)),
    });
    expect(anonLinks).toHaveLength(1);
    expect(anonLinks[0]).toHaveAttribute("href", `/?author=${encodePublicKey(ANON)}`);
  });

  it("clears hidden profile details when relay visibility changes", async () => {
    const npub = encodePublicKey(ANON);
    await open(`?author=${npub}`);
    await connect();

    const now = Math.floor(Date.now() / 1000);
    const profileSub = FakeRelay.latest.subscriptions.find(
      (s) => !s.closed && s.filters[0].kinds?.includes(0) && s.filters[0].authors?.[0] === ANON,
    )!;
    act(() => {
      profileSub.onevent({
        id: "profile-bad",
        pubkey: ANON,
        created_at: now,
        kind: 0,
        tags: [],
        content: JSON.stringify({
          name: "Abusive Name",
          about: "Abusive bio text",
          picture: "https://example.com",
        }),
        sig: "",
      });
    });

    expect(screen.getAllByText("Abusive Name").length).toBeGreaterThan(0);
    expect(screen.getByText("Abusive bio text")).toBeInTheDocument();

    // Relay broadcasts a new visibility version after a moderator hides the profile
    act(() => {
      profileSub.oncustom?.(["VISIBILITY", "", "v2"]);
    });

    expect(screen.queryByText("Abusive Name")).not.toBeInTheDocument();
    expect(screen.queryByText("Abusive bio text")).not.toBeInTheDocument();
  });

  it("preserves reply drafts and loaded feed when opening a profile and returning", async () => {
    saveSecretKey(generateSecretKey());
    await open();
    await connect();

    const feedSub = FakeRelay.latest.subscriptions.find(
      (s) => !s.closed && s.filters[0].kinds?.includes(1),
    )!;
    const now = Math.floor(Date.now() / 1000);
    act(() => {
      feedSub.onevent({
        id: "post-keep",
        pubkey: QUIZ,
        created_at: now,
        kind: 1,
        tags: [],
        content: "Keep my draft alive",
        sig: "",
      });
      feedSub.oneose();
    });

    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const replyBox = screen.getByRole("textbox", { name: /reply/i });
    fireEvent.change(replyBox, { target: { value: "My unfinished reply" } });

    // Open author profile
    fireEvent.click(screen.getAllByRole("link", { name: /quizclub/i })[0]);
    expect(window.location.search).toBe("?handle=quizclub");

    // Return to feed
    fireEvent.click(screen.getByRole("link", { name: "Back to feed" }));
    expect(window.location.search).toBe("");
    expect(screen.getByDisplayValue("My unfinished reply")).toBeInTheDocument();
    localStorage.clear();
  });
});
