import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import App from "../src/App";
import { EventCard } from "../src/components/EventCard";
import { decodePublicKey, encodePublicKey } from "../src/lib/keys";
import { FakeRelay } from "./fakeRelay";

vi.mock("nostr-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("nostr-tools")>()),
  Relay: (await import("./fakeRelay")).FakeRelay,
}));

const QUIZ = "a".repeat(64);
const ANON = "b".repeat(64);

beforeEach(() => {
  FakeRelay.all = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/members")
      return Response.json({ members: [{ handle: "quizclub", pubkey: QUIZ, role: "club" }] });
    if (url === "/.well-known/nostr.json") return Response.json({ names: { quizclub: QUIZ } });
    return new Response(null, { status: 404 });
  });
});

afterEach(() => {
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

    const profileSub = FakeRelay.latest.subscriptions.find(
      (s) => !s.closed && s.filters[0].kinds?.includes(0) && s.filters[0].authors?.[0] === QUIZ,
    )!;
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
    expect(screen.getByText("Annual campus quiz this Friday!")).toBeInTheDocument();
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
    expect(links).toHaveLength(2);
    for (const link of links)
      expect(link).toHaveAttribute("href", `/?author=${encodePublicKey(ANON)}`);
  });
});
