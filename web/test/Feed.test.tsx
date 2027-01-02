import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Event, Relay } from "nostr-tools";
import { newSecretKey } from "../src/lib/keys";
import { Feed } from "../src/components/Feed";
import { checkClock } from "../src/lib/clock";
import { FakeRelay } from "./fakeRelay";

const NOW = 1765000000;
const REACTION_KIND = 7;

beforeEach(() => {
  vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 500 } }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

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
  const subscription = [...relay.subscriptions]
    .reverse()
    .find((s) => !s.closed && s.filters.some((f) => f.kinds?.includes(1)))!;
  act(() => {
    posts.forEach((p) => subscription.onevent(p));
    if (eose) subscription.oneose();
  });
}

const shownPosts = () =>
  [...document.querySelectorAll(".post-content")].map((element) => element.textContent);
const sinceAskedFor = (relay: FakeRelay) => relay.subscriptions[0].filters.map((f) => f.since);

describe("Loading older posts", () => {
  const postSubs = (r: FakeRelay) =>
    r.subscriptions.filter((s) => s.filters.some((f) => f.kinds?.includes(1)));
  const posts = Array.from({ length: 200 }, (_, i) => post(`Post ${i}`, NOW - i));
  const oldest = posts[199].created_at;

  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState(null, "", "/");
  });

  it("restarts a timed out initial load without marking partial history as complete", () => {
    vi.useFakeTimers();
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, posts.slice(0, 5), { eose: false });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    const [first, retry] = postSubs(relay);
    expect(first.closed).toBe(true);
    expect(retry.filters).toEqual(first.filters);
    act(() => first.oneose());
    expect(screen.getByText("Loading posts…")).toBeInTheDocument();
    send(relay, posts);
    expect(shownPosts()).toHaveLength(200);
    expect(screen.getByText("Load older posts")).toBeEnabled();
  });

  it("retries the same page after a timeout and ignores a late EOSE", () => {
    vi.useFakeTimers();
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, posts);
    fireEvent.click(screen.getByText("Load older posts"));
    const page = postSubs(relay)[1];
    send(relay, [post("Partial", oldest - 5)], { eose: false });
    act(() => {
      vi.advanceTimersByTime(60_000);
      page.oneose();
    });
    expect(page.closed).toBe(true);
    expect(screen.queryByText("Partial")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Retry loading older posts"));
    expect(postSubs(relay)[2].filters).toEqual(page.filters);
    send(relay, [post("Last", oldest - 1)]);
    expect(shownPosts().at(-1)).toBe("Last");
    expect(
      screen.queryByText(/Load older posts|Retry loading older posts/),
    ).not.toBeInTheDocument();
  });

  it("keeps paging when the relay caps each filter at 100", async () => {
    const relay = connectedRelay();
    vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 100 } }));
    render(feed(relay));
    send(relay, posts.slice(0, 100));
    fireEvent.click(await screen.findByText("Load older posts"));
    expect(postSubs(relay)[1].filters[1].limit).toBe(100);
    send(relay, posts.slice(100));
    fireEvent.click(screen.getByText("Load older posts"));
    expect(postSubs(relay)[2].filters[0].until).toBe(oldest);
    send(relay, [post("Last", oldest - 1)]);
    expect(shownPosts()).toHaveLength(201);
    expect(
      screen.queryByText(/Load older posts|Retry loading older posts/),
    ).not.toBeInTheDocument();
  });

  it("checks for older posts until an empty page when relay information is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unavailable")));
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, posts.slice(0, 3));
    fireEvent.click(await screen.findByText("Load older posts"));
    send(relay, [posts[2], posts[3]]);
    fireEvent.click(screen.getByText("Load older posts"));
    send(relay, [posts[3]]);
    expect(shownPosts()).toHaveLength(4);
    expect(
      screen.queryByText(/Load older posts|Retry loading older posts/),
    ).not.toBeInTheDocument();
  });

  it("continues past an extra event on both the initial and older pages", () => {
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, [post("New", NOW + 1), ...posts]);
    fireEvent.click(screen.getByText("Load older posts"));
    const older = Array.from({ length: 201 }, (_, i) => post(`Older ${i}`, oldest - i - 1));
    send(relay, older);
    fireEvent.click(screen.getByText("Load older posts"));
    expect(postSubs(relay)[2].filters[0].until).toBe(oldest - 201);
    send(relay, [older[200]]);
    expect(shownPosts()).toHaveLength(402);
    expect(screen.queryByText("Load older posts")).not.toBeInTheDocument();
  });

  it("pages past invalid events and keeps the newest calendar edit across pages", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 2 } }));
    const relay = connectedRelay();
    render(feed(relay));
    const event = (title: string, time: number, start = "2026-05-01"): Event => ({
      ...post(title, time),
      kind: 31922,
      tags: [
        ["d", "quiz"],
        ["title", title],
        ["start", start],
      ],
    });
    send(relay, [event("Broken", NOW, ""), event("Invalid", NOW - 1, "bad")]);
    fireEvent.click(await screen.findByText("Load older posts"));
    send(relay, [event("Rescheduled", NOW - 2), event("Cancelled draft", NOW - 3, "bad")]);
    fireEvent.click(screen.getByText("Load older posts"));
    expect(postSubs(relay)[2].filters[0].until).toBe(NOW - 3);
    send(relay, [event("Original", NOW - 4)]);
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Rescheduled" })).toBeInTheDocument();
    expect(screen.queryByText("Load older posts")).not.toBeInTheDocument();
  });

  it("doesn't count profiles towards a full page", () => {
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, [...posts.slice(0, 199), { ...post("{}", NOW), kind: 0 }]);
    expect(screen.queryByText("Load older posts")).not.toBeInTheDocument();
  });

  it("loads all ties and continues past them without skipping or repeating a post", () => {
    window.history.replaceState(null, "", "/?tag=quiz");
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, posts);
    const button = screen.getByText("Load older posts");
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(postSubs(relay)[1].filters).toEqual([
      { kinds: [1, 6, 1068, 31922, 31923, 30023], "#t": ["quiz"], since: oldest, until: oldest },
      { kinds: [1, 6, 1068, 31922, 31923, 30023], "#t": ["quiz"], until: oldest - 1, limit: 200 },
    ]);
    const ties = Array.from({ length: 201 }, (_, i) => post(`Tie ${i}`, oldest));
    const older = posts.map((p) => post(`Older ${p.content}`, p.created_at - 200));
    send(relay, [posts[199], ...ties, ...older]);
    expect(postSubs(relay)[1].closed).toBe(true);
    expect(relay.subscriptions[0].closed).toBe(false);

    fireEvent.click(button);
    expect(postSubs(relay)[2].filters[0].until).toBe(oldest - 200);
    const last = post("Last", oldest - 201);
    send(relay, [older[199], last]);
    expect(shownPosts()).toEqual([...posts, ...ties, ...older, last].map((p) => p.content));
    expect(screen.queryByText("Load older posts")).not.toBeInTheDocument();
  });

  it("loads near the bottom only once and stops when only the boundary post comes back", () => {
    const observe = vi.fn();
    const disconnect = vi.fn();
    let intersect: () => void;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe = observe;
        disconnect = disconnect;
        constructor(
          callback: (entries: { isIntersecting: boolean }[]) => void,
          options?: IntersectionObserverInit,
        ) {
          if (options?.rootMargin === "0px 0px 300px") {
            intersect = () => callback([{ isIntersecting: true }]);
          }
        }
      },
    );
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, posts);
    expect(observe).toHaveBeenCalledWith(screen.getByText("Load older posts"));
    act(() => {
      intersect();
      intersect();
    });
    expect(postSubs(relay)).toHaveLength(2);
    expect(disconnect).toHaveBeenCalled();
    send(relay, [posts[199]]);
    expect(shownPosts()).toHaveLength(200);
    expect(
      screen.queryByText(/Load older posts|Retry loading older posts/),
    ).not.toBeInTheDocument();
  });

  it("retries an interrupted page without losing live posts or advancing the cursor", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, posts);
    fireEvent.click(screen.getByText("Load older posts"));
    send(first, [post("partial", oldest - 20)], { eose: false });
    first.drop();
    const second = connectedRelay();
    rerender(feed(second));
    expect(postSubs(first)[1].closed).toBe(true);
    expect(postSubs(second)[1].filters).toEqual(postSubs(first)[1].filters);
    act(() => {
      postSubs(first)[1].oneose();
      second.subscriptions[0].onevent(post("Live", NOW + 1));
    });
    send(second, [post("Old", oldest - 1)]);
    expect(shownPosts()).toEqual(["Live", ...posts.map((p) => p.content), "Old"]);
  });
});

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
    expect(sinceAskedFor(first)).toEqual([undefined, undefined, undefined]);
    const quiz = post("quiz", NOW - 100);
    const movie = post("movie", NOW - 200);
    send(first, [quiz, movie]);

    first.drop();
    const second = connectedRelay();
    rerender(feed(second));
    expect(first.subscriptions[0].closed).toBe(true);
    expect(sinceAskedFor(second)).toEqual([NOW - 160, undefined, NOW - 160]);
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
      { kinds: [1, 6, 1068, 31922, 31923, 30023], "#t": ["quiz"], limit: 200 },
      { kinds: [0], limit: 0 },
      { kinds: [5], limit: 0 },
    ]);
    send(first, [post("round one", NOW - 100)]);

    first.drop();
    const second = connectedRelay();
    rerender(feed(second));
    // Profiles have no hashtags, so only the posts are filtered by tag.
    expect(second.subscriptions[0].filters).toEqual([
      { kinds: [1, 6, 1068, 31922, 31923, 30023], "#t": ["quiz"], since: NOW - 160 },
      { kinds: [0], limit: 0 },
      { kinds: [5], since: NOW - 160 },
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
    expect(sinceAskedFor(second)).toEqual([NOW - 70, undefined, NOW - 70]);
  });

  it("isn't fooled by a post dated in the future", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, [post("from the future", NOW + 900)]);

    vi.setSystemTime((NOW + 600) * 1000);
    const second = connectedRelay();
    rerender(feed(second));
    expect(sinceAskedFor(second)).toEqual([NOW - 60, undefined, NOW - 60]);
  });

  it("isn't fooled by one when the computer's clock is fast either", async () => {
    vi.useFakeTimers({ now: (NOW + 1200) * 1000 });
    vi.stubGlobal("fetch", async () =>
      Response.json({}, { headers: { Date: new Date(NOW * 1000).toUTCString() } }),
    );
    await checkClock("ws://relay.test");
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, [post("from the future", NOW + 600)]);

    const second = connectedRelay();
    rerender(feed(second));
    expect(sinceAskedFor(second)).toEqual([NOW - 60, undefined, NOW - 60]);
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
    expect(sinceAskedFor(second)).toEqual([undefined, undefined, undefined]);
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
    expect(sinceAskedFor(third)).toEqual([NOW - 560, undefined, NOW - 560]);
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

it("publishes tagged replies, groups live echoes once and keeps separate drafts", async () => {
  const relay = connectedRelay();
  render(
    <Feed
      relay={relay as unknown as Relay}
      handles={new Map()}
      secretKey={newSecretKey()}
      connected
    />,
  );
  const root = { ...post("Topic", NOW), id: "1".repeat(64) };
  send(relay, [root]);
  fireEvent.click(screen.getByText("Reply"));
  const box = screen.getByLabelText("New reply");
  expect(screen.getByText("Send reply")).toBeDisabled();
  fireEvent.change(box, { target: { value: "Hello #quiz" } });
  const publish = vi.spyOn(relay, "publish").mockRejectedValueOnce(new Error("Refused"));
  fireEvent.click(screen.getByText("Send reply"));
  await screen.findByText("Refused");
  expect(box).toHaveValue("Hello #quiz");
  await act(async () => {
    fireEvent.click(screen.getByText("Send reply"));
  });
  expect(publish).toHaveBeenCalledTimes(2);
  const reply = relay.published[0];
  expect(reply.tags).toContainEqual(["t", "quiz"]);
  expect(reply.tags).toContainEqual(["e", root.id, "", "root", root.pubkey]);
  send(relay, [reply, reply], { eose: false });
  fireEvent.click(screen.getByText("Hide 1 reply"));
  expect(screen.getByText("Hello", { exact: false })).not.toBeVisible();
  fireEvent.click(screen.getByText("Show 1 reply"));
  const buttons = screen.getAllByText("Reply");
  fireEvent.click(buttons[0]);
  fireEvent.change(screen.getByLabelText("New reply"), { target: { value: "Draft" } });
  fireEvent.click(buttons[1]);
  fireEvent.click(screen.getAllByText("Cancel")[1]);
  expect(screen.getByLabelText("New reply")).toHaveValue("Draft");
});

it("keeps the reply composer and draft when a missing parent arrives", async () => {
  const relay = connectedRelay();
  render(
    <Feed
      relay={relay as unknown as Relay}
      handles={new Map()}
      secretKey={newSecretKey()}
      connected
    />,
  );
  const parent = { ...post("Topic", NOW), id: "1".repeat(64) };
  const child = {
    ...post("Question", NOW + 1),
    id: "2".repeat(64),
    tags: [["e", parent.id, "", "root"]],
  };
  send(relay, [child]);
  fireEvent.click(screen.getByText("Reply"));
  const box = screen.getByLabelText("New reply");
  box.focus();
  fireEvent.change(box, { target: { value: "My answer" } });

  send(relay, [parent], { eose: false });
  expect(shownPosts()).toEqual(["Topic", "Question"]);
  expect(screen.getByLabelText("New reply")).toHaveFocus();
  expect(screen.getByLabelText("New reply")).toHaveValue("My answer");
  await act(async () => {
    fireEvent.click(screen.getByText("Send reply"));
  });
  expect(relay.published[0].tags).toContainEqual(["e", child.id, "", "reply", child.pubkey]);
});

it("keeps calendar cards separate and reporting available on threaded notes", () => {
  const relay = connectedRelay();
  render(
    <Feed
      relay={relay as unknown as Relay}
      handles={new Map()}
      secretKey={newSecretKey()}
      connected
    />,
  );
  const root = { ...post("Topic", NOW), id: "1".repeat(64) };
  const calendar = {
    ...post("Details", NOW + 1),
    kind: 31922,
    tags: [
      ["d", "fest"],
      ["title", "Campus fest"],
      ["start", "2026-12-20"],
    ],
  };
  const reply = { ...post("Answer", NOW + 2), tags: [["e", root.id, "", "root"]] };
  send(relay, [reply, calendar, root]);
  expect(screen.getAllByText("Report")).toHaveLength(2);
  expect(screen.getAllByText("Reply")).toHaveLength(2);
  fireEvent.click(screen.getByText("Hide 1 reply"));
  expect(screen.getByText("Answer")).not.toBeVisible();
  expect(screen.getByText("Campus fest")).toBeVisible();
});

function likes(relay: FakeRelay) {
  return relay.subscriptions.filter((s) => s.filters[0].kinds?.includes(REACTION_KIND));
}

describe("Feed likes subscriptions", () => {
  async function settleVisibility() {
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
  }

  it("keeps a single live reaction subscription when new posts arrive", async () => {
    const first = connectedRelay();
    render(feed(first));
    expect(likes(first)).toHaveLength(0);

    send(first, [post("quiz", NOW - 100), post("movie", NOW - 200)]);
    await settleVisibility();
    expect(likes(first)).toHaveLength(1);
    expect(likes(first)[0].filters).toEqual([
      { kinds: [REACTION_KIND], "#e": ["quiz", "movie"], limit: 500 },
    ]);
    expect(likes(first)[0].closed).toBe(false);

    send(first, [post("live", NOW - 10)], { eose: false });
    send(first, [post("newest", NOW - 5)], { eose: false });
    expect(likes(first)).toHaveLength(1);
    await settleVisibility();
    expect(likes(first)).toHaveLength(2);
    expect(likes(first)[0].closed).toBe(true);
    expect(likes(first)[1].closed).toBe(false);
    expect(likes(first)[1].filters).toEqual([
      { kinds: [REACTION_KIND], "#e": ["newest", "live", "quiz", "movie"], limit: 500 },
    ]);
    expect(likes(first).filter((s) => !s.closed)).toHaveLength(1);
  });

  it("steps until back by 1s when a full page shares the same timestamp", async () => {
    const first = connectedRelay();
    render(feed(first));

    send(first, [post("popular", NOW - 500), post("other", NOW - 600)]);
    await settleVisibility();
    const initialLikeSub = likes(first)[0];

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

    expect(likes(first)[1].filters).toEqual([
      { kinds: [REACTION_KIND], "#e": ["popular", "other"], until: NOW - 100, limit: 500 },
    ]);

    const page2Sub = likes(first)[1];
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
    expect(likes(first)[2].filters).toEqual([
      { kinds: [REACTION_KIND], "#e": ["popular", "other"], until: NOW - 101, limit: 500 },
    ]);

    const page3Sub = likes(first)[2];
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

  function mockObservers() {
    type Rec = {
      cb: (entries: IntersectionObserverEntry[]) => void;
      targets: Set<Element>;
    };
    let recs: Rec[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        private rec: Rec;
        constructor(cb: (entries: IntersectionObserverEntry[]) => void) {
          this.rec = { cb, targets: new Set() };
          recs.push(this.rec);
        }
        observe(el: Element) {
          this.rec.targets.add(el);
        }
        unobserve(el: Element) {
          this.rec.targets.delete(el);
        }
        disconnect() {
          this.rec.targets.clear();
          recs = recs.filter((r) => r !== this.rec);
        }
      },
    );
    return (predicate: (id: string) => boolean) => {
      act(() => {
        for (const rec of recs) {
          const entries: IntersectionObserverEntry[] = [];
          for (const target of rec.targets) {
            const id = (target as HTMLElement).dataset?.id;
            if (!id) continue;
            entries.push({ target, isIntersecting: predicate(id) } as IntersectionObserverEntry);
          }
          if (entries.length > 0) rec.cb(entries);
        }
      });
    };
  }

  function likeEvent(id: string, targetId: string, pubkey: string, createdAt = NOW): Event {
    return {
      id,
      pubkey,
      created_at: createdAt,
      kind: REACTION_KIND,
      tags: [["e", targetId]],
      content: "+",
      sig: "",
    };
  }

  it("stays within a small subscription cap across repeated pagination", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 2 } }));
    const notify = mockObservers();
    const relay = connectedRelay();
    const cap = 5;
    let peakOpen = 0;
    let peakReactionOpen = 0;

    const origSubscribe = relay.subscribe.bind(relay);
    relay.subscribe = (filters, handlers) => {
      const openNow = relay.subscriptions.filter((s) => !s.closed).length;
      expect(openNow).toBeLessThan(cap);
      const res = origSubscribe(filters, handlers);
      const totalOpen = relay.subscriptions.filter((s) => !s.closed).length;
      const reactionOpen = relay.subscriptions.filter(
        (s) => !s.closed && s.filters.some((f) => f.kinds?.includes(REACTION_KIND)),
      ).length;
      peakOpen = Math.max(peakOpen, totalOpen);
      peakReactionOpen = Math.max(peakReactionOpen, reactionOpen);
      expect(reactionOpen).toBeLessThanOrEqual(2);
      return res;
    };

    render(feed(relay));
    const pages = Array.from({ length: 5 }, (_, p) => [
      post(`p${p}-a`, NOW - p * 2),
      post(`p${p}-b`, NOW - p * 2 - 1),
    ]);

    send(relay, pages[0]);
    for (const s of relay.subscriptions) {
      if (!s.closed && s.filters.some((f) => f.kinds?.includes(0) && f.authors)) {
        act(() => s.oneose());
      }
    }
    notify((id) => id.startsWith("p0-"));
    await settleVisibility();
    act(() => likes(relay)[0].oneose());

    for (let p = 1; p < pages.length; p++) {
      fireEvent.click(await screen.findByText("Load older posts"));
      send(relay, pages[p]);
      notify((id) => id.startsWith(`p${p}-`));
      await settleVisibility();
      expect(likes(relay)).toHaveLength(p + 1);
      for (const s of likes(relay)) {
        if (!s.closed) act(() => s.oneose());
      }
    }

    expect(shownPosts()).toHaveLength(10);
    expect(peakReactionOpen).toBeLessThanOrEqual(2);
    expect(peakOpen).toBeLessThanOrEqual(cap);
  });

  it("updates live likes on older pages and catches up when scrolling back", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 2 } }));
    const notify = mockObservers();
    const relay = connectedRelay();
    render(feed(relay));

    send(relay, [post("p1-a", NOW - 1), post("p1-b", NOW - 2)]);
    notify((id) => id.startsWith("p1-"));
    await settleVisibility();
    act(() => likes(relay).at(-1)!.oneose());

    fireEvent.click(await screen.findByText("Load older posts"));
    send(relay, [post("p2-a", NOW - 3), post("p2-b", NOW - 4)]);
    notify((id) => id.startsWith("p2-"));
    await settleVisibility();
    const p2LiveSub = likes(relay)
      .filter((s) => !s.closed)
      .at(-1)!;
    expect(p2LiveSub.filters[0]["#e"]).toEqual(["p2-a", "p2-b"]);

    // Live like arrives for older page post while visible.
    const olderLike = likeEvent("like-p2", "p2-a", "b".repeat(64));
    act(() => p2LiveSub.onevent(olderLike));
    act(() => p2LiveSub.oneose());
    const p2Article = document.querySelector('[data-id="p2-a"]')!;
    expect(p2Article.querySelector("button.like-button")).toHaveAttribute("aria-label", "Like (1)");

    // Scroll back to p1; a like created while p1 was off-screen is replayed on catch-up.
    notify((id) => id.startsWith("p1-"));
    await settleVisibility();
    expect(p2LiveSub.closed).toBe(true);
    const p1CatchupSub = likes(relay)
      .filter((s) => !s.closed)
      .at(-1)!;
    expect(p1CatchupSub.filters[0]["#e"]).toEqual(["p1-a", "p1-b"]);
    act(() => {
      p1CatchupSub.onevent(likeEvent("like-p1-missed", "p1-a", "c".repeat(64)));
      p1CatchupSub.oneose();
    });
    const p1Article = document.querySelector('[data-id="p1-a"]')!;
    expect(p1Article.querySelector("button.like-button")).toHaveAttribute("aria-label", "Like (1)");
  });

  it("reconnects reaction subscriptions without double-counting", async () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, [post("quiz", NOW - 10)]);
    await settleVisibility();
    const firstLikeSub = likes(first)[0];
    const sharedLike = likeEvent("like-1", "quiz", "b".repeat(64));
    act(() => {
      firstLikeSub.onevent(sharedLike);
      firstLikeSub.oneose();
    });
    expect(screen.getByRole("button", { name: "Like (1)" })).toBeInTheDocument();

    first.drop();
    const second = connectedRelay();
    rerender(feed(second));
    expect(firstLikeSub.closed).toBe(true);
    await settleVisibility();

    const secondLikeSub = likes(second)[0];
    expect(secondLikeSub.closed).toBe(false);
    act(() => {
      secondLikeSub.onevent(sharedLike);
      secondLikeSub.onevent(likeEvent("like-2", "quiz", "c".repeat(64)));
      secondLikeSub.oneose();
    });
    expect(screen.getByRole("button", { name: "Like (2)" })).toBeInTheDocument();
  });

  it("closes previous feed reaction subscriptions when changing hashtag or tab", async () => {
    try {
      const relay = connectedRelay();
      render(
        <Feed
          relay={relay as unknown as Relay}
          handles={new Map()}
          currentPubkey={"a".repeat(64)}
        />,
      );
      send(relay, [post("quiz", NOW - 10)]);
      await settleVisibility();
      const initialSub = likes(relay)[0];
      expect(initialSub.closed).toBe(false);

      // Switching to empty Bookmarks tab closes the active live reaction subscription.
      fireEvent.click(screen.getByRole("tab", { name: "Bookmarks" }));
      await settleVisibility();
      expect(initialSub.closed).toBe(true);

      // Switch back, reopen, then switch hashtag feed and confirm cleanup.
      fireEvent.click(screen.getByRole("tab", { name: "All posts" }));
      await settleVisibility();
      const restoredSub = likes(relay).at(-1)!;
      expect(restoredSub.closed).toBe(false);

      act(() => {
        window.history.pushState(null, "", "/?tag=quiz");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await settleVisibility();
      expect(restoredSub.closed).toBe(true);
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("shows trending hashtags as links and hides the bar when none exist", async () => {
    const relay = new FakeRelay();
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          tags: [
            { tag: "quiz", count: 4 },
            { tag: "mess", count: 2 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { unmount } = render(<Feed relay={relay as unknown as Relay} handles={new Map()} />);
      const nav = await screen.findByRole("navigation", { name: "Trending hashtags" });
      expect(nav).toHaveTextContent("#quiz");
      expect(nav).toHaveTextContent("#mess");
      expect(screen.getByRole("link", { name: "#quiz" })).toHaveAttribute("href", "?tag=quiz");
      unmount();

      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ tags: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      render(<Feed relay={relay as unknown as Relay} handles={new Map()} />);
      await act(async () => {});
      expect(
        screen.queryByRole("navigation", { name: "Trending hashtags" }),
      ).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("hides trending hashtags on the Bookmarks tab", async () => {
    const relay = new FakeRelay();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ tags: [{ tag: "quiz", count: 4 }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    try {
      render(
        <Feed
          relay={relay as unknown as Relay}
          handles={new Map()}
          currentPubkey={"a".repeat(64)}
        />,
      );
      expect(await screen.findByRole("navigation", { name: "Trending hashtags" })).toBeVisible();
      fireEvent.click(screen.getByRole("tab", { name: "Bookmarks" }));
      expect(screen.queryByRole("navigation", { name: "Trending hashtags" })).toBeNull();
      fireEvent.click(screen.getByRole("tab", { name: "All posts" }));
      expect(screen.getByRole("navigation", { name: "Trending hashtags" })).toBeVisible();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Feed while you're reading", () => {
  // jsdom doesn't lay pages out, so this stands in: the feed starts 200 px down the page and
  // every post is 100 px tall. `scrolled` is how far down the page you've scrolled.
  const FEED_TOP = 200;
  const POST_HEIGHT = 100;
  let scrolled = 0;
  const scrollBy = vi.fn((_x: number, y: number) => (scrolled += y));
  const scrollIntoView = vi.fn();
  const me = "b".repeat(64);

  function rect(top: number, height: number) {
    return { top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top };
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW * 1000 });
    scrolled = 0;
    scrollBy.mockClear();
    scrollIntoView.mockClear();
    vi.stubGlobal("scrollBy", scrollBy);
    vi.spyOn(window, "scrollY", "get").mockImplementation(() => scrolled);
    Element.prototype.scrollIntoView = scrollIntoView;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains("feed")) return rect(FEED_TOP - scrolled, 10_000) as DOMRect;
      if (this.classList.contains("post")) {
        // Posts sit in thread rows, so count them in the order they're on the page.
        const index = Array.from(document.querySelectorAll(".feed .post")).indexOf(this);
        return rect(FEED_TOP + index * POST_HEIGHT - scrolled, POST_HEIGHT) as DOMRect;
      }
      return rect(0, 0) as DOMRect;
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function scrollTo(y: number) {
    scrolled = y;
    fireEvent.scroll(window);
  }

  /** A feed with three posts on screen, scrolled down to the third. */
  function readingFeed(props: { currentPubkey?: string } = {}) {
    const relay = connectedRelay();
    render(<Feed relay={relay as unknown as Relay} handles={new Map()} {...props} />);
    send(relay, [post("one", NOW - 100), post("two", NOW - 200), post("three", NOW - 300)]);
    scrollTo(450);
    return relay;
  }

  const live = (relay: FakeRelay, ...posts: Event[]) => send(relay, posts, { eose: false });
  const newPostsButton = () => screen.queryByRole("button", { name: /new post/ });

  it("shows new posts straight away at the top of the feed", () => {
    const relay = connectedRelay();
    render(feed(relay));
    send(relay, [post("one", NOW - 100)]);
    live(relay, post("new", NOW));
    expect(shownPosts()).toEqual(["new", "one"]);
    expect(newPostsButton()).not.toBeInTheDocument();
  });

  it("holds new posts back when you've scrolled down, and counts them", () => {
    const relay = readingFeed();
    live(relay, post("new", NOW - 50));
    expect(shownPosts()).toEqual(["one", "two", "three"]);
    expect(newPostsButton()).toHaveTextContent("1 new post");
    expect(newPostsButton()).not.toHaveTextContent("posts");

    live(relay, post("newer", NOW - 20), post("newest", NOW - 10), post("new", NOW - 50));
    expect(newPostsButton()).toHaveTextContent("3 new posts");
    // Nothing on screen moved, so there was nothing to put back.
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it("shows the new posts and scrolls up when the button is pressed with the keyboard", async () => {
    // userEvent waits on real timers between key presses.
    vi.useRealTimers();
    const user = userEvent.setup();
    const relay = readingFeed();
    live(relay, post("new", NOW - 50), post("newer", NOW - 20));

    await user.tab();
    expect(newPostsButton()).toHaveFocus();
    await user.keyboard("{Enter}");

    expect(shownPosts()).toEqual(["newer", "new", "one", "two", "three"]);
    expect(newPostsButton()).not.toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    expect(screen.getByRole("region", { name: "Posts" })).toHaveFocus();
  });

  describe("after a post is hidden or unhidden", () => {
    const all = [1, 2, 3, 4, 5, 6].map((n) => post(`post ${n}`, NOW - n * 100));
    const [first, second, third, fourth, fifth, sixth] = all;
    let view: ReturnType<typeof render>;

    const feedSubs = (relay: FakeRelay) =>
      relay.subscriptions.filter((s) => !s.closed && s.filters.some((f) => f.kinds?.includes(1)));

    /** The relay's answer to the newest request, from these posts, two at a time. */
    function answer(relay: FakeRelay, visible: Event[]) {
      // Older pages wait a second in case there are more changes.
      act(() => vi.advanceTimersByTime(1000));
      const { filters } = feedSubs(relay).at(-1)!;
      const found = filters
        .filter((f) => f.kinds?.includes(1))
        .flatMap(({ since = 0, until = Infinity }) =>
          visible.filter((p) => p.created_at >= since && p.created_at <= until).slice(0, 2),
        );
      send(relay, found);
    }

    /** The relay sends the version on every change, and first thing on a new subscription. */
    function moderate(relay: FakeRelay, version: string) {
      for (let i = 0; i < 2; i++) {
        const sub = relay.subscriptions.filter((s) => !s.closed && s.oncustom).at(-1)!;
        act(() => sub.oncustom!(["VISIBILITY", "chaupal-feed", version]));
      }
    }

    /** Three pages of two posts, scrolled so that the row with this index is the first in view. */
    async function readingPages(index: number, posts = all) {
      vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 2 } }));
      const relay = connectedRelay();
      view = render(feed(relay));
      await act(async () => {});
      moderate(relay, "v1");
      answer(relay, posts);
      for (let page = 0; page < 2; page++) {
        fireEvent.click(screen.getByText("Load older posts"));
        answer(relay, posts);
      }
      expect(shownPosts()).toHaveLength(posts.length);
      if (index > 0) scrollTo(FEED_TOP + index * POST_HEIGHT + 50);
      return relay;
    }

    const top = (content: string) =>
      [...document.querySelectorAll<HTMLElement>(".feed .post")]
        .find((element) => element.querySelector(".post-content")?.textContent === content)!
        .getBoundingClientRect().top;

    it("loads the older pages again and leaves out what was hidden on them", async () => {
      const relay = await readingPages(0);
      const seventh = post("post 7", NOW - 700);
      const eighth = post("post 8", NOW - 800);
      const visible = [first, second, third, fifth, sixth, seventh, eighth];
      moderate(relay, "v2");
      expect(shownPosts()).toEqual([]);

      // At the top of the feed there's no place to keep, so the first page shows straight away.
      answer(relay, visible);
      expect(shownPosts()).toEqual(["post 1", "post 2"]);
      expect(screen.getByText("Loading older posts…")).toBeDisabled();
      answer(relay, visible);
      answer(relay, visible);
      expect(shownPosts()).toEqual(["post 1", "post 2", "post 3", "post 5", "post 6"]);

      // It went as far back as before and no further, and paging goes on from there.
      expect(feedSubs(relay)).toHaveLength(1);
      fireEvent.click(screen.getByText("Load older posts"));
      answer(relay, visible);
      expect(shownPosts()).toEqual(visible.map((p) => p.content));
    });

    it("keeps the post you're reading where it was when one above it is hidden", async () => {
      const relay = await readingPages(3);
      const before = top("post 4");
      const visible = all.filter((p) => p !== first);
      moderate(relay, "v2");
      for (let page = 0; page < 2; page++) {
        answer(relay, visible);
        // Not all back yet, so nothing shows, rather than a different part of the feed.
        expect(shownPosts()).toEqual([]);
        expect(screen.getByText("Loading posts…")).toBeVisible();
      }
      answer(relay, visible);
      expect(shownPosts()).toEqual(visible.map((p) => p.content));
      expect(top("post 4")).toBe(before);
    });

    // Newest first, "a reply" is on the first page, but it's shown under "post 6" from the last one.
    const root = { ...sixth, id: "6".repeat(64) };
    const reply = { ...post("a reply", NOW - 150), tags: [["e", root.id, "", "root"]] };
    const withReply = [first, reply, second, third, fourth, root];
    const threaded = ["post 1", "post 2", "post 3", "post 4", "post 6", "a reply"];

    it.each([
      ["below a reply", 1],
      ["that is a reply", 5],
    ])("keeps your place at a post %s whose thread starts on an older page", async (_, index) => {
      const relay = await readingPages(index, withReply);
      expect(shownPosts()).toEqual(threaded);
      const reading = threaded[index];
      const before = top(reading);
      moderate(relay, "v2");
      for (let page = 0; page < 2; page++) {
        answer(relay, withReply);
        // The reply would still move, so nothing shows until every page is back.
        expect(shownPosts()).toEqual([]);
      }
      answer(relay, withReply);
      expect(shownPosts()).toEqual(threaded);
      expect(top(reading)).toBe(before);
    });

    it("goes to the next post when the one you're reading is hidden", async () => {
      const relay = await readingPages(3);
      const before = top("post 5");
      const visible = all.filter((p) => p !== fourth);
      moderate(relay, "v2");
      answer(relay, visible);
      answer(relay, visible);
      answer(relay, visible);
      expect(shownPosts()).toEqual(visible.map((p) => p.content));
      expect(top("post 5")).toBe(before);
    });

    it("goes to the post above when everything from there on is hidden", async () => {
      const relay = await readingPages(4);
      const before = top("post 4");
      const visible = [second, third, fourth];
      moderate(relay, "v2");
      answer(relay, visible);
      answer(relay, visible);
      expect(shownPosts()).toEqual(visible.map((p) => p.content));
      expect(top("post 4")).toBe(before);
    });

    it("brings back an unhidden post on an older page", async () => {
      const relay = await readingPages(5);
      const back = post("unhidden", NOW - 350);
      const visible = [first, second, third, back, fourth, fifth, sixth];
      const before = top("post 6");
      moderate(relay, "v2");
      for (let page = 0; page < 4; page++) answer(relay, visible);
      expect(shownPosts()).toEqual(visible.map((p) => p.content));
      expect(top("post 6")).toBe(before);
    });

    it("keeps your place when there's another change before it's back", async () => {
      const relay = await readingPages(3);
      const before = top("post 4");
      moderate(relay, "v2");
      answer(
        relay,
        all.filter((p) => p !== first),
      );
      const visible = all.slice(2);
      moderate(relay, "v3");
      answer(relay, visible);
      expect(shownPosts()).toEqual([]);
      answer(relay, visible);
      expect(shownPosts()).toEqual(visible.map((p) => p.content));
      expect(top("post 4")).toBe(before);
    });

    it("loads the older pages once when several posts are hidden in a row", async () => {
      const relay = await readingPages(5);
      const before = top("post 6");
      const olderPages = () =>
        relay.subscriptions.filter((s) => s.filters.some((f) => f.until !== undefined)).length;
      const loaded = olderPages();
      for (let hidden = 1; hidden <= 3; hidden++) {
        moderate(relay, `v${hidden + 1}`);
        // The posts go straight away. Only loading the older ones waits.
        expect(shownPosts()).toEqual([]);
        send(relay, all.slice(hidden, hidden + 2));
        act(() => vi.advanceTimersByTime(900));
      }
      expect(olderPages()).toBe(loaded);

      act(() => vi.advanceTimersByTime(100));
      answer(relay, all.slice(3));
      expect(olderPages()).toBe(loaded + 1);
      expect(shownPosts()).toEqual(["post 4", "post 5", "post 6"]);
      expect(top("post 6")).toBe(before);
    });

    it("shows what has loaded after 3 seconds, even if posts keep being hidden", async () => {
      const relay = await readingPages(3);
      const before = top("post 4");
      moderate(relay, "v2");
      act(() => vi.advanceTimersByTime(900));
      send(relay, [first, second]);
      act(() => vi.advanceTimersByTime(900));
      moderate(relay, "v3");
      send(relay, [first, second]);
      act(() => vi.advanceTimersByTime(1199));
      expect(shownPosts()).toEqual([]);
      act(() => vi.advanceTimersByTime(1));
      expect(shownPosts()).toEqual(["post 1", "post 2"]);

      // The next one doesn't start the wait again: posts show as soon as they're back.
      moderate(relay, "v4");
      send(relay, [first, second]);
      expect(shownPosts()).toEqual(["post 1", "post 2"]);

      // Once the post you were reading is here, it goes back where it was.
      answer(relay, all);
      expect(shownPosts()).toEqual(["post 1", "post 2", "post 3", "post 4"]);
      expect(top("post 4")).toBe(before);
      answer(relay, all);
      expect(shownPosts()).toEqual(all.map((p) => p.content));
      expect(top("post 4")).toBe(before);
    });

    it("doesn't load further back each time", async () => {
      const relay = await readingPages(0);
      let visible = all.concat([7, 8, 9, 10].map((n) => post(`post ${n}`, NOW - n * 100)));
      for (let change = 1; change <= 3; change++) {
        // Two new posts, and one hidden, so the pages end in different places every time.
        visible = [
          post(`new ${change}b`, NOW + change * 2 + 1),
          post(`new ${change}a`, NOW + change * 2),
          ...visible.filter((p) => p !== all[change]),
        ];
        moderate(relay, `v${change + 1}`);
        while (!screen.queryByText("Load older posts")) answer(relay, visible);
        expect(shownPosts().at(-1)).toBe("post 6");
      }
      fireEvent.click(screen.getByText("Load older posts"));
      answer(relay, visible);
      expect(shownPosts().slice(-3)).toEqual(["post 6", "post 7", "post 8"]);
    });

    it("leaves you where you are if you scroll while it's loading", async () => {
      const relay = await readingPages(3);
      moderate(relay, "v2");
      answer(relay, all);
      scrollTo(0);
      // Still so after another change, which starts loading again.
      moderate(relay, "v3");
      scrollBy.mockClear();
      for (let page = 0; page < 3; page++) answer(relay, all);
      expect(shownPosts()).toEqual(all.map((p) => p.content));
      expect(scrollBy).not.toHaveBeenCalled();
      expect(scrolled).toBe(0);
    });

    it("keeps your place when the page gets shorter than where you were", async () => {
      const relay = await readingPages(5);
      const before = top("post 6");
      // The browser never leaves you past the end of the page.
      vi.spyOn(document.documentElement, "scrollHeight", "get").mockImplementation(
        () => window.innerHeight + FEED_TOP + (shownPosts().length || 6) * POST_HEIGHT - 50,
      );
      vi.spyOn(window, "scrollY", "get").mockImplementation(
        () =>
          (scrolled = Math.min(
            scrolled,
            document.documentElement.scrollHeight - window.innerHeight,
          )),
      );
      const visible = all.filter((p) => p !== first);
      moderate(relay, "v2");
      for (let page = 0; page < 3; page++) answer(relay, visible);
      expect(shownPosts()).toEqual(visible.map((p) => p.content));
      expect(top("post 6")).toBe(before);
    });

    it("keeps new posts behind the button", async () => {
      const relay = await readingPages(3);
      const before = top("post 4");
      const [seen, hidden, unseen] = [10, 20, 30].map((n) => post(`new ${n}`, NOW + n));
      send(relay, [seen, hidden], { eose: false });
      expect(screen.getByRole("button", { name: "2 new posts" })).toBeVisible();

      // One of them is hidden, and another one is posted before the feed is back.
      const visible = [unseen, seen, ...all];
      moderate(relay, "v2");
      for (let page = 0; page < 4; page++) answer(relay, visible);
      expect(shownPosts()).toEqual(all.map((p) => p.content));
      expect(top("post 4")).toBe(before);
      fireEvent.click(screen.getByRole("button", { name: "2 new posts" }));
      expect(shownPosts()).toEqual(visible.map((p) => p.content));
    });

    it("carries on after the connection drops while it's loading", async () => {
      const relay = await readingPages(3);
      const before = top("post 4");
      const visible = all.filter((p) => p !== first);
      moderate(relay, "v2");
      answer(relay, visible);
      relay.connected = false;
      view.rerender(feed(relay));
      act(() => relay.subscriptions.filter((s) => !s.closed).forEach((s) => s.onclose?.()));
      // It doesn't say "Loading posts…" until the connection is back.
      act(() => vi.advanceTimersByTime(3000));
      expect(shownPosts()).toEqual(["post 2", "post 3"]);

      const next = connectedRelay();
      view.rerender(feed(next));
      moderate(next, "v2");
      answer(next, visible);
      answer(next, visible);
      expect(shownPosts()).toEqual(visible.map((p) => p.content));
      expect(top("post 4")).toBe(before);
    });

    it("shows what it has and offers a retry when an older page fails", async () => {
      const relay = await readingPages(5);
      moderate(relay, "v2");
      answer(relay, all);
      act(() => feedSubs(relay).at(-1)!.onclose!());
      expect(shownPosts()).toEqual(["post 1", "post 2"]);
      fireEvent.click(screen.getByText("Retry loading older posts"));
      answer(relay, all);
      expect(shownPosts()).toEqual(["post 1", "post 2", "post 3", "post 4"]);
    });
  });

  it("keeps your place when a post above it is deleted", () => {
    const relay = readingFeed();
    const topOfThree = () =>
      screen.getByText("three").closest(".post")!.getBoundingClientRect().top;
    const before = topOfThree();
    const deletion = (id: string) => ({
      ...post(`delete ${id}`, NOW),
      kind: 5,
      tags: [["e", id]],
    });
    live(relay, deletion("a post that isn't here"));
    expect(scrollBy).not.toHaveBeenCalled();
    live(relay, deletion("one"));
    expect(shownPosts()).toEqual(["two", "three"]);
    expect(topOfThree()).toBe(before);
  });

  it("shows a reply in its thread straight away while you're reading, and keeps your place", () => {
    const relay = connectedRelay();
    render(feed(relay));
    // Threads only link 64-character hex ids, so these posts use real-looking ones.
    const root = { ...post("root", NOW - 100), id: "1".repeat(64) };
    const middle = { ...post("middle", NOW - 200), id: "2".repeat(64) };
    const reading = { ...post("reading", NOW - 300), id: "3".repeat(64) };
    send(relay, [root, middle, reading]);
    scrollTo(450);
    const readingPost = () =>
      [...document.querySelectorAll<HTMLElement>(".feed .post")].find(
        (element) => element.dataset.id === reading.id,
      )!;
    const before = readingPost().getBoundingClientRect().top;

    const reply: Event = {
      ...post("a reply", NOW - 10),
      id: "4".repeat(64),
      tags: [["e", root.id, "", "root"]],
    };
    live(relay, reply);

    // It goes into its thread, under the root, and isn't counted as a new post.
    expect(shownPosts()).toEqual(["root", "a reply", "middle", "reading"]);
    expect(newPostsButton()).not.toBeInTheDocument();
    // It landed above what you were reading, so the page scrolled to keep that post still.
    expect(scrollBy).toHaveBeenCalledWith(0, POST_HEIGHT);
    expect(readingPost().getBoundingClientRect().top).toBe(before);
  });

  it("holds a reply whose thread isn't on screen, like a new post", () => {
    const relay = readingFeed();
    const reply: Event = {
      ...post("reply to an older post", NOW - 10),
      id: "5".repeat(64),
      tags: [["e", "9".repeat(64), "", "root"]],
    };
    live(relay, reply);
    // There's no thread on screen to put it in, so it waits behind the button.
    expect(shownPosts()).toEqual(["one", "two", "three"]);
    expect(newPostsButton()).toHaveTextContent("1 new post");

    fireEvent.click(newPostsButton()!);
    expect(shownPosts()).toContain("reply to an older post");
    expect(newPostsButton()).not.toBeInTheDocument();
  });

  it("shows your own new post straight away, without the others", () => {
    const relay = readingFeed({ currentPubkey: me });
    live(relay, post("theirs", NOW - 50), { ...post("mine", NOW), pubkey: me });
    expect(shownPosts()).toEqual(["mine", "one", "two", "three"]);
    expect(newPostsButton()).toHaveTextContent("1 new post");
    // Your post went in above what you were reading, so the page scrolled to make up for it.
    expect(scrollBy).toHaveBeenCalledWith(0, POST_HEIGHT);
  });

  it("shows a late older post without counting it, and keeps your place", () => {
    const relay = readingFeed();
    // You're reading "three". This post goes in between "one" and "two", above it.
    live(relay, post("late", NOW - 150));
    expect(shownPosts()).toEqual(["one", "late", "two", "three"]);
    expect(newPostsButton()).not.toBeInTheDocument();
    expect(scrollBy).toHaveBeenCalledWith(0, POST_HEIGHT);
  });

  it("shows the waiting posts when you scroll back up to the top by hand", () => {
    const relay = readingFeed();
    live(relay, post("new", NOW - 50));
    act(() => scrollTo(FEED_TOP - 10));
    expect(shownPosts()).toEqual(["new", "one", "two", "three"]);
    expect(newPostsButton()).not.toBeInTheDocument();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("tells screen readers once a burst of posts has stopped arriving", () => {
    const relay = readingFeed();
    const status = screen.getByRole("status");
    live(relay, post("a", NOW - 50));
    act(() => vi.advanceTimersByTime(500));
    live(relay, post("b", NOW - 40));
    act(() => vi.advanceTimersByTime(500));
    live(relay, post("c", NOW - 30));
    expect(status).toBeEmptyDOMElement();

    act(() => vi.advanceTimersByTime(1000));
    expect(status).toHaveTextContent("3 new posts");
  });

  it("doesn't announce a second, bigger burst while it's still arriving", () => {
    const relay = readingFeed();
    const status = screen.getByRole("status");
    // A first burst of three settles and is announced.
    live(relay, post("a", NOW - 30), post("b", NOW - 29), post("c", NOW - 28));
    act(() => vi.advanceTimersByTime(1000));
    expect(status).toHaveTextContent("3 new posts");
    fireEvent.click(newPostsButton()!);
    expect(status).toBeEmptyDOMElement();

    // A second burst of ten arrives a post at a time. When the third lands, the count is 3
    // again, but it's still arriving, so nothing should be announced yet.
    for (let i = 0; i < 10; i++) {
      live(relay, post(`burst ${i}`, NOW - 20 + i));
      act(() => vi.advanceTimersByTime(100));
      expect(status).toBeEmptyDOMElement();
    }
    act(() => vi.advanceTimersByTime(1000));
    expect(status).toHaveTextContent("10 new posts");
  });

  it("counts a reply to a waiting post as part of that post, not a new one", () => {
    const relay = readingFeed();
    const waitingPost: Event = { ...post("a new post", NOW - 30), id: "6".repeat(64) };
    const reply: Event = {
      ...post("a reply to it", NOW - 20),
      id: "7".repeat(64),
      tags: [["e", waitingPost.id, "", "root"]],
    };
    live(relay, waitingPost, reply);
    // The reply will show inside the new post's thread, so the button stands for one post.
    expect(newPostsButton()).toHaveTextContent("1 new post");

    fireEvent.click(newPostsButton()!);
    expect(shownPosts()).toEqual(["a new post", "a reply to it", "one", "two", "three"]);
  });

  it("doesn't hold back posts that come with the first load", () => {
    const relay = connectedRelay();
    render(feed(relay));
    scrollTo(450);
    send(relay, [post("one", NOW - 100), post("two", NOW - 200)]);
    expect(shownPosts()).toEqual(["one", "two"]);
  });

  it("holds back posts caught up after a reconnect", () => {
    const first = connectedRelay();
    const { rerender } = render(feed(first));
    send(first, [post("one", NOW - 100), post("two", NOW - 200), post("three", NOW - 300)]);
    scrollTo(450);

    first.drop();
    const second = connectedRelay();
    rerender(feed(second));
    send(second, [post("missed", NOW - 30), post("one", NOW - 100)]);
    expect(shownPosts()).toEqual(["one", "two", "three"]);
    expect(newPostsButton()).toHaveTextContent("1 new post");
  });
});

it("looks up older profiles by feed author and keeps newer live edits", async () => {
  const relay = connectedRelay();
  render(<Feed relay={relay as unknown as Relay} handles={new Map()} secretKey={newSecretKey()} />);
  const first = post("Notice", NOW);
  const profile = { ...post('{"name":"Quiz Club"}', NOW - 10000), kind: 0 };
  send(relay, [first, post("Second notice", NOW - 1)]);
  const lookup = relay.subscriptions.find(
    (s) => s.filters[0].kinds?.includes(0) && s.filters[0].authors,
  );
  expect(lookup?.filters[0].authors).toEqual([first.pubkey]);
  act(() => {
    lookup!.onevent(profile);
    lookup!.oneose();
  });
  expect(screen.getAllByText("Quiz Club")).toHaveLength(2);
  expect(screen.getAllByText("Report profile")).toHaveLength(2);
  expect(lookup!.closed).toBe(true);
  send(relay, [{ ...profile, created_at: NOW, content: '{"name":"New name"}' }], { eose: false });
  expect(screen.getAllByText("New name")).toHaveLength(2);
});

it("respects the relay cap, queues new authors and reloads on reconnect", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 2 } }));
  const relay = connectedRelay();
  const { rerender, unmount } = render(feed(relay));
  const authors = ["a", "b", "c", "d"].map((letter) => letter.repeat(64));
  const events = authors.map((pubkey, i) => ({ ...post("Note " + i, NOW - i), pubkey }));
  const lookups = (r: FakeRelay) =>
    r.subscriptions.filter((s) => s.filters[0].authors && !s.closed);
  send(relay, events.slice(0, 2));
  await screen.findByText("Load older posts");
  expect(lookups(relay)).toHaveLength(1);
  expect(lookups(relay)[0].filters[0].authors).toEqual(authors.slice(0, 2));
  fireEvent.click(screen.getByText("Load older posts"));
  send(relay, events.slice(2, 3));
  send(relay, events.slice(3), { eose: false });
  expect(lookups(relay)).toHaveLength(1);
  act(() => lookups(relay)[0].oneose());
  expect(lookups(relay)[0].filters[0].authors).toEqual(authors.slice(2));
  const second = connectedRelay();
  rerender(feed(second));
  expect(lookups(relay)).toHaveLength(0);
  expect(lookups(second)[0].filters[0].authors).toHaveLength(2);
  unmount();
  expect(lookups(second)).toHaveLength(0);
});

it.each(["CLOSED", "timeout"])(
  "retries failed profile authors on the next feed change after %s",
  (failure) => {
    vi.useFakeTimers();
    try {
      const relay = connectedRelay();
      render(feed(relay));
      const first = post("First", NOW);
      const second = { ...post("Second", NOW - 1), pubkey: "b".repeat(64) };
      const lookups = () => relay.subscriptions.filter((s) => s.filters[0].authors);
      send(relay, [first, second]);
      const lookup = lookups()[0];
      expect(lookup.filters[0].authors).toEqual([first.pubkey, second.pubkey]);
      act(() => {
        if (failure === "CLOSED") lookup.onclose!();
        else vi.advanceTimersByTime(60_000);
      });
      expect(lookup.closed).toBe(true);
      expect(lookups()).toHaveLength(1);

      send(relay, [post("Third", NOW + 1)], { eose: false });
      expect(lookups()).toHaveLength(2);
      expect(lookups()[1].filters).toEqual(lookup.filters);
      act(() => lookups()[1].oneose());
      send(relay, [post("Fourth", NOW + 2)], { eose: false });
      expect(lookups()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  },
);
