import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { Event, Relay } from "nostr-tools";
import { Composer } from "../src/components/Composer";
import { Feed } from "../src/components/Feed";
import { FollowingFeed } from "../src/components/FollowingFeed";
import { expirationTags, expiresAt, expiryLabel, hideExpired, isExpired } from "../src/lib/expiry";
import { storedKeySigner } from "../src/lib/signer";
import { newSecretKey, publicKeyOf } from "../src/lib/keys";
import { RelayPool } from "../src/lib/pool";
import { groupThreads } from "../src/lib/threads";
import { FakeRelay } from "./fakeRelay";

const NOW = 1765000000; // 6 December 2025, 11:16:40 am IST
const HOUR = 3600;
const DAY = 24 * HOUR;

const id = (n: number) => String(n).repeat(64);

function post(
  n: number,
  {
    expires,
    replyTo,
    at = NOW - 100 + n,
  }: { expires?: number; replyTo?: number; at?: number } = {},
): Event {
  const tags: string[][] = [];
  if (replyTo !== undefined) tags.push(["e", id(replyTo), "", "root"]);
  if (expires !== undefined) tags.push(["expiration", String(expires)]);
  return {
    id: id(n),
    pubkey: "a".repeat(64),
    created_at: at,
    kind: 1,
    tags,
    content: `Post ${n}`,
    sig: "",
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW * 1000 });
  vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 500 } }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Reading an expiry", () => {
  it("reads the first tag, as the relay does", () => {
    expect(expiresAt(post(1))).toBeNull();
    expect(expiresAt(post(1, { expires: NOW }))).toBe(NOW);
    expect(expiresAt({ tags: [["expiration", "soon"]] })).toBeNull();
    expect(expiresAt({ tags: [["expiration"]] })).toBeNull();
    const twice = [
      ["expiration", "5"],
      ["expiration", "9"],
    ];
    expect(expiresAt({ tags: twice })).toBe(5);
  });

  it("has expired from that second on", () => {
    expect(isExpired(post(1, { expires: NOW }), NOW - 1)).toBe(false);
    expect(isExpired(post(1, { expires: NOW }), NOW)).toBe(true);
    expect(isExpired(post(1), NOW)).toBe(false);
  });

  it.each([
    [7 * DAY - 5, "Expires in 7 days"],
    [2 * DAY, "Expires in 2 days"],
    [DAY, "Expires in 1 day"],
    [DAY - 60, "Expires in 1 day"],
    [3 * HOUR, "Expires in 3 hours"],
    [HOUR - 10, "Expires in 1 hour"],
    [59 * 60, "Expires in 59 minutes"],
    [60, "Expires in 1 minute"],
    [20, "Expires in less than a minute"],
    [0, "Expired"],
  ])("counts down: %i seconds", (left, label) => {
    expect(expiryLabel(NOW + left, NOW)).toBe(label);
  });
});

describe("hideExpired", () => {
  const shown = (posts: Event[]) =>
    hideExpired(groupThreads(posts), NOW).map((rows) =>
      rows.map((row) => (row.expired ? "expired" : row.event.content)),
    );
  const gone = NOW - 10;

  it("takes out expired posts and keeps the rest", () => {
    expect(shown([post(1), post(2, { expires: gone }), post(3, { expires: NOW + 10 })])).toEqual([
      ["Post 1"],
      ["Post 3"],
    ]);
  });

  it("keeps a row for an expired post that has replies", () => {
    expect(shown([post(1, { expires: gone }), post(2, { replyTo: 1 })])).toEqual([
      ["expired", "Post 2"],
    ]);
  });

  it("drops a thread once all of it has expired", () => {
    expect(shown([post(1, { expires: gone }), post(2, { replyTo: 1, expires: gone })])).toEqual([]);
  });

  it("only keeps the expired replies that hold something up", () => {
    const nested = (n: number, parent: number, expires?: number) => {
      const reply = post(n, { replyTo: 1, expires });
      reply.tags.push(["e", id(parent), "", "reply"]);
      return reply;
    };
    expect(shown([post(1), nested(2, 1, gone), nested(3, 1, gone), nested(4, 3)])).toEqual([
      ["Post 1", "expired", "Post 4"],
    ]);
  });
});

describe("An open feed", () => {
  function open(posts: Event[], secretKey?: Uint8Array) {
    const relay = new FakeRelay();
    relay.connected = true;
    render(
      <Feed
        relay={relay as unknown as Relay}
        handles={new Map()}
        signer={secretKey ? storedKeySigner(secretKey) : null}
        currentPubkey={secretKey ? publicKeyOf(secretKey) : null}
      />,
    );
    const subscription = relay.subscriptions.find((s) => s.filters[0].kinds?.includes(1))!;
    act(() => {
      posts.forEach((p) => subscription.onevent(p));
      subscription.oneose();
    });
    return subscription;
  }
  const shownPosts = () =>
    [...document.querySelectorAll(".post-content")].map((element) => element.textContent);
  const pass = (seconds: number) => act(() => vi.advanceTimersByTime(seconds * 1000));

  it("counts down and takes the post out when it expires", () => {
    open([post(1), post(2, { expires: NOW + 2 * HOUR })]);
    expect(screen.getByText("Expires in 2 hours")).toBeInTheDocument();
    pass(HOUR);
    expect(screen.getByText("Expires in 1 hour")).toBeInTheDocument();
    pass(HOUR - 1);
    expect(shownPosts()).toEqual(["Post 2", "Post 1"]);
    pass(1);
    expect(shownPosts()).toEqual(["Post 1"]);
    expect(screen.queryByText(/Expires/)).not.toBeInTheDocument();
  });

  it("leaves a note in place of an expired post with replies", () => {
    open([post(1, { expires: NOW + 60 }), post(2, { replyTo: 1 })]);
    expect(screen.queryByText("This post has expired")).not.toBeInTheDocument();
    pass(60);
    expect(shownPosts()).toEqual(["Post 2"]);
    expect(screen.getByText("This post has expired")).toBeInTheDocument();
    expect(screen.getByText("↳ Replying to an expired post")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Hide 1 reply" }));
    expect(screen.getByText("Post 2")).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Show 1 reply" }));
    expect(screen.getByText("Post 2")).toBeVisible();
  });

  it("labels a poll and takes it out when it expires", () => {
    const poll = { ...post(1, { expires: NOW + 60 }), kind: 1068 };
    poll.tags.push(["option", "a", "Yes"], ["option", "b", "No"], ["endsAt", String(NOW + 30)]);
    open([poll]);
    expect(screen.getByText("Expires in 1 minute")).toBeInTheDocument();
    pass(60);
    expect(screen.queryByText("Yes")).not.toBeInTheDocument();
    expect(screen.getByText(/No posts yet/)).toBeInTheDocument();
  });

  it.each([
    ["cancelled", "Cancel"],
    ["sent", "Send reply"],
  ])("keeps a post while you write a reply to it, until it's %s", async (_, button) => {
    open([post(1), post(2, { expires: NOW + 60 })], newSecretKey());
    fireEvent.click(screen.getAllByRole("button", { name: "Reply" })[0]);
    const box = screen.getByLabelText("New reply");
    fireEvent.change(box, { target: { value: "Is it still there?" } });
    pass(90);
    expect(box).toBeInTheDocument();
    expect(box).toHaveValue("Is it still there?");
    expect(screen.getByText("Expired")).toBeInTheDocument();

    const form = box.closest("form")!;
    await act(async () => fireEvent.click(within(form).getByRole("button", { name: button })));
    expect(box).not.toBeInTheDocument();
    expect(shownPosts()).toEqual(["Post 1"]);
  });

  it("takes an expired post off the new posts button before you click it", () => {
    const top = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    top.mockReturnValue({ top: -100, bottom: 100 } as DOMRect);
    const subscription = open([post(1)]);
    act(() => {
      subscription.onevent(post(2));
      subscription.onevent(post(3, { expires: NOW + 60 }));
    });
    const button = screen.getByRole("button", { name: /new post/ });
    expect(button).toHaveTextContent("2 new posts");
    pass(60);
    expect(button).toHaveTextContent("1 new post");
    expect(button).not.toHaveTextContent("posts");

    HTMLElement.prototype.scrollIntoView = () => {};
    fireEvent.click(button);
    expect(shownPosts()).toEqual(["Post 2", "Post 1"]);
  });

  it("says there are no posts once the last one expires", () => {
    open([post(1, { expires: NOW + 60 })]);
    pass(60);
    expect(screen.getByText(/No posts yet/)).toBeInTheDocument();
  });

  it("labels a post that arrives long after the page was opened", () => {
    const subscription = open([post(1)]);
    pass(DAY);
    act(() => subscription.onevent(post(2, { at: NOW + DAY, expires: NOW + 2 * DAY })));
    expect(screen.getByText("Expires in 1 day")).toBeInTheDocument();
  });

  it("shows posts without an expiry as before", () => {
    open([post(1), post(2, { replyTo: 1 })]);
    pass(30 * DAY);
    expect(shownPosts()).toEqual(["Post 1", "Post 2"]);
    expect(screen.queryByText(/xpire/)).not.toBeInTheDocument();
  });
});

describe("The Following feed", () => {
  it("counts down and takes the post out when it expires", async () => {
    const url = "ws://localhost:8000/";
    const me = "b".repeat(64);
    const relay = new FakeRelay(url);
    relay.succeed();
    const pool = new RelayPool({ makeRelay: (u) => new FakeRelay(u) as unknown as Relay });
    pool.setMain(url, relay as unknown as Relay);
    const follows = { ...post(9), pubkey: me, kind: 3, tags: [["p", "a".repeat(64)]] };
    render(
      <FollowingFeed
        pool={pool}
        ourUrl={url}
        pubkey={me}
        readRelays={[url]}
        trusted={[url]}
        onAllow={() => {}}
        handles={new Map()}
        followListEvent={follows}
      />,
    );
    const pass = (seconds: number) => act(() => vi.advanceTimersByTimeAsync(seconds * 1000));
    const send = async (kind: number, events: Event[]) => {
      const sub = relay.subscriptions.find((s) => s.filters.some((f) => f.kinds?.includes(kind)))!;
      act(() => {
        events.forEach((event) => sub.onevent(event));
        sub.oneose();
      });
      await pass(0);
    };
    await pass(0);
    await send(10002, []);
    await send(1, [post(1), post(2, { expires: NOW + 120 }), post(3, { expires: NOW - 5 })]);

    expect(screen.getByText("Post 2")).toBeInTheDocument();
    expect(screen.getByText("Expires in 2 minutes")).toBeInTheDocument();
    expect(screen.queryByText("Post 3")).not.toBeInTheDocument();
    await pass(120);
    expect(screen.queryByText("Post 2")).not.toBeInTheDocument();
    expect(screen.getByText("Post 1")).toBeInTheDocument();
  });
});

describe("Remove after", () => {
  function open() {
    const relay = new FakeRelay();
    const key = newSecretKey();
    render(
      <Composer
        relay={relay as unknown as Relay}
        signer={storedKeySigner(key)}
        pubkey={publicKeyOf(key)}
        connected
      />,
    );
    return relay;
  }
  const choose = (value: string) =>
    fireEvent.change(screen.getByLabelText("Remove after"), { target: { value } });
  const send = async () => {
    fireEvent.change(screen.getByLabelText("New post"), { target: { value: "Lost ID card #lhc" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Post" })));
  };

  it("adds no tag unless you ask", async () => {
    const relay = open();
    await send();
    expect(relay.published[0].tags).toEqual([["t", "lhc"]]);
  });

  it("adds an expiration tag, then goes back to Never", async () => {
    const relay = open();
    choose("1d");
    await send();
    expect(relay.published[0].tags).toEqual([
      ["t", "lhc"],
      ["expiration", String(NOW + DAY)],
    ]);
    expect(screen.getByLabelText("Remove after")).toHaveValue("never");
    await send();
    expect(relay.published[1].tags).toEqual([["t", "lhc"]]);
  });

  it("takes a date and time in IST, and only in the future", async () => {
    const relay = open();
    choose("custom");
    await send();
    expect(screen.getByText(/Pick a time in the future/)).toBeInTheDocument();
    const at = screen.getByLabelText("Remove at (IST)");
    fireEvent.change(at, { target: { value: "2025-12-06T11:00" } });
    await send();
    expect(relay.published).toHaveLength(0);

    fireEvent.change(at, { target: { value: "2025-12-06T12:00" } });
    await send();
    const expected = Date.parse("2025-12-06T12:00+05:30") / 1000;
    expect(relay.published[0].tags).toContainEqual(["expiration", String(expected)]);
  });

  it("makes the tag for each choice", () => {
    expect(expirationTags("never", "", NOW)).toEqual([]);
    expect(expirationTags("7d", "", NOW)).toEqual([["expiration", String(NOW + 7 * DAY)]]);
    expect(expirationTags("custom", "", NOW)).toBeNull();
  });
});
