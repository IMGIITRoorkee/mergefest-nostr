import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { Event, Relay } from "nostr-tools";
import App from "../src/App";
import { Feed } from "../src/components/Feed";
import { FollowingFeed } from "../src/components/FollowingFeed";
import { MutedSettings } from "../src/components/MutedSettings";
import { SharedPost } from "../src/components/SharedPost";
import { newSecretKey, publicKeyOf, saveSecretKey } from "../src/lib/keys";
import { MUTE_LIST_KIND } from "../src/lib/muteList";
import { createMutes, NOTHING_MUTED, type Mutes } from "../src/lib/mutes";
import { RelayPool } from "../src/lib/pool";
import { postLink } from "../src/lib/post-links";
import { FakeRelay } from "./fakeRelay";

vi.mock("nostr-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("nostr-tools")>()),
  Relay: (await import("./fakeRelay")).FakeRelay,
}));

const RIYA = "a".repeat(64);
const KABIR = "b".repeat(64);
const NOW = 1765000000;

let n = 0;
function post(pubkey: string, content: string, parent?: Event, root = parent): Event {
  n += 1;
  const tags =
    parent && root
      ? [
          ["e", root.id, "", "root"],
          ["e", parent.id, "", "reply"],
        ]
      : [];
  const id = n.toString(16).padStart(64, "0");
  return { id, pubkey, created_at: NOW + n, kind: 1, tags, content, sig: "" };
}

const shownPosts = () => [...document.querySelectorAll(".post-content")].map((e) => e.textContent);
const feedSubs = (relay: FakeRelay) =>
  relay.subscriptions.filter((s) => s.filters.some((f) => f.kinds?.includes(1)));

beforeEach(() => {
  FakeRelay.all = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/api/admin/reports")) return new Response(null, { status: 403 });
    return Response.json({ names: {}, limitation: { max_limit: 500 } });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the feed", () => {
  const secretKey = newSecretKey();
  const me = publicKeyOf(secretKey);

  function setup(posts: Event[]) {
    const relay = new FakeRelay();
    relay.connected = true;
    const feed = (mutes: Mutes) => (
      <Feed
        relay={relay as unknown as Relay}
        handles={new Map()}
        secretKey={secretKey}
        currentPubkey={me}
        mutes={mutes}
        onMute={async () => {}}
      />
    );
    const { rerender } = render(feed(NOTHING_MUTED));
    act(() => {
      posts.forEach((p) => feedSubs(relay)[0].onevent(p));
      feedSubs(relay)[0].oneose();
    });
    return {
      relay,
      mute: (people: string[], words: string[] = []) =>
        rerender(feed(createMutes(people, words, me))),
    };
  }

  it("hides muted people and words, and brings them back without asking the relay", () => {
    const { relay, mute } = setup([
      post(KABIR, "Quiz on Friday"),
      post(RIYA, "Lost my keys"),
      post(KABIR, "कल परीक्षा है"),
      post(KABIR, "Mess is open"),
      post(me, "My quiz"),
    ]);
    const before = shownPosts();
    expect(before).toHaveLength(5);

    mute([RIYA], ["quiz", "परीक्षा"]);
    expect(shownPosts()).toEqual(["My quiz", "Mess is open"]);

    mute([RIYA]);
    expect(shownPosts()).toEqual(before.filter((text) => text !== "Lost my keys"));

    mute([]);
    expect(shownPosts()).toEqual(before);
    expect(feedSubs(relay)).toHaveLength(1);
  });

  it("hides muted replies in threads, but keeps other people's replies to them", () => {
    const root = post(KABIR, "Who has the notes?");
    const muted = post(RIYA, "Not me", root);
    const answer = post(KABIR, "Ask the library", muted, root);
    const other = post(KABIR, "Found the quiz", root);
    const { mute } = setup([root, muted, answer, other]);
    expect(screen.getByText("Hide 3 replies")).toBeInTheDocument();

    mute([RIYA], ["quiz"]);
    expect(shownPosts()).toEqual(["Who has the notes?", "Ask the library"]);
    expect(screen.getByText("Hide 1 reply")).toBeInTheDocument();
    expect(screen.getByText("In reply to a post you muted")).toBeInTheDocument();

    mute([]);
    expect(shownPosts()).toHaveLength(4);
    expect(screen.queryByText("In reply to a post you muted")).not.toBeInTheDocument();
  });

  it("keeps a reply to a muted thread", () => {
    const root = post(RIYA, "Muted start");
    const { mute } = setup([root, post(KABIR, "Still here", root)]);
    mute([RIYA]);
    expect(shownPosts()).toEqual(["Still here"]);
  });

  it("doesn't count muted posts as new", () => {
    const { relay, mute } = setup([post(KABIR, "First")]);
    mute([RIYA]);
    vi.spyOn(
      screen.getByRole("region", { name: "Posts" }),
      "getBoundingClientRect",
    ).mockReturnValue({ top: -500 } as DOMRect);
    act(() => feedSubs(relay)[0].onevent(post(RIYA, "Muted and new")));
    expect(screen.queryByRole("button", { name: /new post/ })).not.toBeInTheDocument();
    act(() => feedSubs(relay)[0].onevent(post(KABIR, "Second")));
    expect(screen.getByRole("button", { name: /1 new post/ })).toBeInTheDocument();
  });

  it("keeps your place when muted posts above it go away", () => {
    const { mute } = setup([
      post(KABIR, "Reading this"),
      post(RIYA, "Above, muted"),
      post(KABIR, "Top"),
    ]);
    // Each post is 100px tall, and you've scrolled 150px down.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const posts = [...document.querySelectorAll("[data-id]")];
      const top = Math.max(0, posts.indexOf(this)) * 100 - 150;
      return { top, bottom: top + 100 } as DOMRect;
    });
    const scrollBy = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    mute([RIYA]);
    expect(scrollBy).toHaveBeenCalledWith(0, -100);
  });

  it("gives a half-written reply back when its post is unmuted", () => {
    const { mute } = setup([post(RIYA, "Any plans?")]);
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const box = () => within(screen.getByRole("article")).getByRole("textbox");
    fireEvent.change(box(), { target: { value: "Half a reply" } });
    mute([RIYA]);
    expect(screen.getByText("You've muted everything here.")).toBeInTheDocument();
    mute([]);
    expect(box()).toHaveValue("Half a reply");
  });

  it("has no Mute on your own posts", () => {
    setup([post(me, "Mine"), post(RIYA, "Hers")]);
    expect(screen.getAllByRole("button", { name: /^Mute / })).toHaveLength(1);
  });
});

it("hides muted posts in the Following feed", async () => {
  vi.useFakeTimers();
  const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
  const url = "ws://localhost:8000/";
  const relay = new FakeRelay(url);
  relay.connected = true;
  const pool = new RelayPool();
  pool.setMain(url, relay as unknown as Relay);
  const me = "1".repeat(64);
  const follows = {
    ...post(me, ""),
    kind: 3,
    tags: [
      ["p", RIYA],
      ["p", KABIR],
    ],
  };
  const lists: string[] = [url];
  const feed = (mutes: Mutes) => (
    <FollowingFeed
      pool={pool}
      ourUrl={url}
      pubkey={me}
      readRelays={lists}
      trusted={lists}
      onAllow={() => {}}
      handles={new Map()}
      followListEvent={follows}
      mutes={mutes}
    />
  );
  const { rerender } = render(feed(createMutes([RIYA], ["quiz"], me)));
  await flush();
  act(() => relay.subscriptions[0].oneose());
  await flush();
  act(() => {
    const sub = feedSubs(relay)[0];
    sub.onevent(post(RIYA, "Lost my keys"));
    sub.onevent(post(KABIR, "Quiz on Friday"));
    sub.onevent(post(KABIR, "Mess is open"));
    sub.oneose();
  });
  expect(shownPosts()).toEqual(["Mess is open"]);
  rerender(feed(NOTHING_MUTED));
  expect(shownPosts()).toHaveLength(3);
  expect(feedSubs(relay)).toHaveLength(1);
});

it("asks before showing a muted post you opened from a link", async () => {
  const { finalizeEvent } = await import("nostr-tools");
  const relay = new FakeRelay();
  relay.connected = true;
  const shared = finalizeEvent(
    { kind: 1, created_at: NOW, tags: [], content: "Quiz on Friday" },
    newSecretKey(),
  );
  const code = new URL(postLink(shared, relay.url)!).searchParams.get("post")!;
  render(
    <SharedPost
      code={code}
      relay={relay as unknown as Relay}
      connected
      handles={new Map()}
      secretKey={null}
      backHref="/"
      mutes={createMutes([], ["quiz"], KABIR)}
    />,
  );
  act(() => relay.subscriptions[0].onevent(shared));
  expect(shownPosts()).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Show it anyway" }));
  expect(shownPosts()).toEqual(["Quiz on Friday"]);
});

describe("the Muted list", () => {
  function setup(onChange = vi.fn(async () => {})) {
    const relay = new FakeRelay();
    relay.connected = true;
    render(
      <MutedSettings
        mutes={createMutes([RIYA], ["quiz"], KABIR)}
        loaded
        relay={relay as unknown as Relay}
        handles={new Map([[RIYA, "riya"]])}
        onChange={onChange}
        onClose={() => {}}
      />,
    );
    return onChange;
  }
  const add = (text: string) => {
    fireEvent.change(screen.getByLabelText("Word to mute"), { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "Mute word" }));
  };

  it("removes people and words", async () => {
    const onChange = setup();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Unmute riya" })));
    expect(onChange).toHaveBeenLastCalledWith({ type: "p", value: RIYA, mute: false });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Unmute quiz" })));
    expect(onChange).toHaveBeenLastCalledWith({ type: "word", value: "quiz", mute: false });
  });

  it("adds a word, unless it's empty or already there", async () => {
    const onChange = setup();
    add("  ");
    expect(screen.getByRole("alert")).toHaveTextContent("Type a word to mute.");
    add("QUIZ");
    expect(screen.getByRole("alert")).toHaveTextContent("You've already muted that word.");
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => add("परीक्षा"));
    expect(onChange).toHaveBeenCalledWith({ type: "word", value: "परीक्षा", mute: true });
    expect(screen.getByLabelText("Word to mute")).toHaveValue("");
  });

  it("keeps what you typed if saving fails", async () => {
    setup(vi.fn(async () => Promise.reject(new Error("No relay took it."))));
    await act(async () => add("exam"));
    expect(screen.getByRole("alert")).toHaveTextContent("No relay took it.");
    expect(screen.getByLabelText("Word to mute")).toHaveValue("exam");
  });
});

it("mutes from a post, then undoes it, without loading the feed again", async () => {
  vi.useFakeTimers();
  localStorage.clear();
  const secretKey = newSecretKey();
  saveSecretKey(secretKey);
  render(<App />);
  await act(async () => FakeRelay.latest.succeed());
  const relay = FakeRelay.latest;
  // Answers the question asked just before publishing: is there a newer list?
  const answer = async () => {
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(async () => {
      relay.subscriptions
        .filter((s) => !s.closed && s.filters[0].kinds?.includes(MUTE_LIST_KIND))
        .forEach((s) => s.oneose());
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  const lists = () => relay.published.filter((e) => e.kind === MUTE_LIST_KIND);
  act(() => {
    relay.subscriptions[0].onevent({
      ...post(RIYA, JSON.stringify({ name: "Riya" })),
      kind: 0,
    });
    relay.subscriptions[0].onevent(post(RIYA, "Lost my keys"));
    relay.subscriptions[0].onevent(post(KABIR, "Mess is open"));
    relay.subscriptions[0].oneose();
  });

  fireEvent.click(screen.getByRole("button", { name: "Mute Riya" }));
  await answer();
  expect(lists().at(-1)?.tags).toEqual([["p", RIYA]]);
  expect(shownPosts()).toEqual(["Mess is open"]);
  expect(screen.getByText("Muted Riya.")).toBeInTheDocument();

  const undo = screen.getByRole("button", { name: "Undo" });
  fireEvent.click(undo);
  await answer();
  expect(lists().at(-1)?.tags).toEqual([]);
  expect(shownPosts()).toEqual(["Mess is open", "Lost my keys"]);
  expect(screen.queryByText("Muted Riya.")).not.toBeInTheDocument();
  expect(feedSubs(relay)).toHaveLength(1);

  // The message goes away by itself once you're not on it, and the list still has them.
  fireEvent.click(screen.getByRole("button", { name: "Mute Riya" }));
  await answer();
  act(() => (document.activeElement as HTMLElement).blur());
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(screen.queryByText("Muted Riya.")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Muted" }));
  expect(screen.getByRole("list", { name: "Muted people" })).toBeInTheDocument();
});
