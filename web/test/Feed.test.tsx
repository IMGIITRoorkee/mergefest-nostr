import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import type { Event, Relay } from "nostr-tools";
import { Feed } from "../src/components/Feed";
import { FakeRelay } from "./fakeRelay";

const NOW = 1765000000;
const REACTION_KIND = 7;

function post(content: string, createdAt: number): Event {
  return {
    id: content,
    pubkey: "a".repeat(64),
    created_at: createdAt,
    kind: 1,
    tags: [],
    content,
    sig: "",
  };
}

const feed = (relay: FakeRelay) => <Feed relay={relay as unknown as Relay} handles={new Map()} />;

function connectedRelay() {
  const relay = new FakeRelay();
  relay.connected = true;
  return relay;
}

/** Send these posts as the relay would, then EOSE unless told not to. */
function send(relay: FakeRelay, posts: Event[], { eose = true } = {}) {
  const [subscription] = relay.subscriptions;
  act(() => {
    posts.forEach((p) => subscription.onevent(p));
    if (eose) subscription.oneose();
  });
}

const shownPosts = () =>
  [...document.querySelectorAll(".post-content")].map((element) => element.textContent);
const sinceAskedFor = (relay: FakeRelay) => relay.subscriptions[0].filters.map((f) => f.since);

describe("Feed after a reconnect", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW * 1000 });
  });
  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState(null, "", "/");
  });

  it("asks only for what it missed, and shows no post twice", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    expect(sinceAskedFor(first)).toEqual([undefined, undefined]);
    const quiz = post("quiz", NOW - 100);
    const movie = post("movie", NOW - 200);
    send(first, [quiz, movie]);

    first.drop();
    const second = connectedRelay();
    rerender(feed(second));
    expect(first.subscriptions[0].closed).toBe(true);
    expect(sinceAskedFor(second)).toEqual([NOW - 160, NOW - 160]);
    // The old posts stay while it catches up.
    expect(shownPosts()).toEqual(["quiz", "movie"]);

    // "lost keys" was made in the same second as the last post we had.
    send(second, [post("cricket", NOW - 50), post("lost keys", NOW - 100), quiz]);
    expect(shownPosts()).toHaveLength(4);
    expect(new Set(shownPosts())).toEqual(new Set(["cricket", "quiz", "lost keys", "movie"]));
  });

  it("keeps the tag when catching up on a hashtag page", () => {
    window.history.replaceState(null, "", "/?tag=quiz");
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    expect(first.subscriptions[0].filters).toEqual([
      { kinds: [1], "#t": ["quiz"], limit: 200 },
      { kinds: [0] },
    ]);
    send(first, [post("round one", NOW - 100)]);

    first.drop();
    const second = connectedRelay();
    rerender(feed(second));
    // Profiles have no hashtags, so only the posts are filtered by tag.
    expect(second.subscriptions[0].filters).toEqual([
      { kinds: [1], "#t": ["quiz"], since: NOW - 160 },
      { kinds: [0], since: NOW - 160 },
    ]);
    send(second, [post("round two", NOW - 50), post("round one", NOW - 100)]);
    expect(shownPosts()).toEqual(["round two", "round one"]);
  });

  it("counts posts that arrived live", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, [post("quiz", NOW - 500)]);
    send(first, [post("live", NOW - 10)], { eose: false });

    const second = connectedRelay();
    rerender(feed(second));
    expect(sinceAskedFor(second)).toEqual([NOW - 70, NOW - 70]);
  });

  it("isn't fooled by a post dated in the future", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, [post("from the future", NOW + 900)]);

    vi.setSystemTime((NOW + 600) * 1000);
    const second = connectedRelay();
    rerender(feed(second));
    expect(sinceAskedFor(second)).toEqual([NOW - 60, NOW - 60]);
  });

  it("loads everything again if the connection dropped before EOSE", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, [post("newest", NOW - 10)], { eose: false });
    first.drop();
    // nostr-tools gives up waiting for EOSE, on a connection that's already gone.
    act(() => first.subscriptions[0].oneose());

    const second = connectedRelay();
    rerender(feed(second));
    expect(sinceAskedFor(second)).toEqual([undefined, undefined]);
    send(second, [post("newest", NOW - 10), post("older", NOW - 1000)]);
    expect(shownPosts()).toEqual(["newest", "older"]);
  });

  it("asks from the same time again if it dropped while catching up", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, [post("quiz", NOW - 500)]);
    const second = connectedRelay();
    rerender(feed(second));
    send(second, [post("newest", NOW - 10)], { eose: false });
    second.drop();

    const third = connectedRelay();
    rerender(feed(third));
    expect(sinceAskedFor(third)).toEqual([NOW - 560, NOW - 560]);
  });

  it("doesn't go back to the loading message", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    expect(screen.getByText("Loading posts…")).toBeInTheDocument();
    send(first, [post("quiz", NOW)]);
    rerender(feed(connectedRelay()));
    expect(screen.queryByText("Loading posts…")).not.toBeInTheDocument();
  });
});

describe("Feed likes subscriptions", () => {
  it("subscribes only for newly arrived posts without reopening existing subscriptions", () => {
    const first = connectedRelay();
    render(feed(first));
    expect(first.subscriptions).toHaveLength(1);

    // Initial batch of 2 posts opens one batched #e subscription for both IDs.
    send(first, [post("quiz", NOW - 100), post("movie", NOW - 200)]);
    expect(first.subscriptions).toHaveLength(2);
    expect(first.subscriptions[1].filters).toEqual([
      { kinds: [REACTION_KIND], "#e": ["quiz", "movie"], limit: 500 },
    ]);
    expect(first.subscriptions[1].closed).toBe(false);

    // A new post arrives later: existing subscription stays open and only the new ID is queried.
    send(first, [post("live", NOW - 10)], { eose: false });
    expect(first.subscriptions).toHaveLength(3);
    expect(first.subscriptions[1].closed).toBe(false);
    expect(first.subscriptions[2].filters).toEqual([
      { kinds: [REACTION_KIND], "#e": ["live"], limit: 500 },
    ]);
  });

  it("pages backward with until and steps back by 1s when a full page shares the same timestamp", () => {
    const first = connectedRelay();
    render(feed(first));

    send(first, [post("popular", NOW - 500), post("other", NOW - 600)]);
    const initialLikeSub = first.subscriptions[1];

    // Page 1: 500 likes at timestamp NOW - 100 -> next page asks with until = NOW - 100.
    const page1: Event[] = Array.from({ length: 500 }, (_, i) => ({
      id: `p1-${i}`,
      pubkey: i.toString(16).padStart(64, "0"),
      created_at: NOW - 100,
      kind: REACTION_KIND,
      tags: [["e", "popular"]],
      content: "+",
      sig: "",
    }));
    act(() => {
      page1.forEach((ev) => initialLikeSub.onevent(ev));
      initialLikeSub.oneose();
    });

    expect(first.subscriptions).toHaveLength(3);
    expect(first.subscriptions[2].filters).toEqual([
      { kinds: [REACTION_KIND], "#e": ["popular", "other"], until: NOW - 100, limit: 500 },
    ]);

    // Page 2: another full page of 500 likes all at the SAME timestamp NOW - 100 -> steps until back by 1s.
    const page2Sub = first.subscriptions[2];
    const page2: Event[] = Array.from({ length: 500 }, (_, i) => ({
      id: `p2-${i}`,
      pubkey: (500 + i).toString(16).padStart(64, "0"),
      created_at: NOW - 100,
      kind: REACTION_KIND,
      tags: [["e", "popular"]],
      content: "+",
      sig: "",
    }));
    act(() => {
      page2.forEach((ev) => page2Sub.onevent(ev));
      page2Sub.oneose();
    });

    expect(page2Sub.closed).toBe(true);
    expect(first.subscriptions).toHaveLength(4);
    expect(first.subscriptions[3].filters).toEqual([
      { kinds: [REACTION_KIND], "#e": ["popular", "other"], until: NOW - 101, limit: 500 },
    ]);

    // Page 3: older likes on "other" post arrive at NOW - 101 and count cleanly.
    const page3Sub = first.subscriptions[3];
    const otherLikes: Event[] = [0, 1, 2].map((i) => ({
      id: `other-${i}`,
      pubkey: (1000 + i).toString(16).padStart(64, "0"),
      created_at: NOW - 101,
      kind: REACTION_KIND,
      tags: [["e", "other"]],
      content: "+",
      sig: "",
    }));
    act(() => {
      otherLikes.forEach((ev) => page3Sub.onevent(ev));
      page3Sub.oneose();
    });

    expect(screen.getByRole("button", { name: "Like (1000)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Like (3)" })).toBeInTheDocument();
  });
});
