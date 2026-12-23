import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Event, Relay } from "nostr-tools";
import { FollowingFeed } from "../src/components/FollowingFeed";
import { RelayPool } from "../src/lib/pool";
import { FakeRelay } from "./fakeRelay";

const OUR = "ws://localhost:8000/";
const B = "ws://localhost:8001/";
const C = "ws://localhost:8002/";
const ME = "1".repeat(64);
const RIYA = "2".repeat(64); // writes only to relay B
const KABIR = "3".repeat(64); // writes to our relay and C

let n = 0;
function event(pubkey: string, kind: number, tags: string[][], content = "", created_at = 1000) {
  n += 1;
  return { id: `${n}`.padStart(64, "0"), pubkey, created_at, kind, tags, content, sig: "" };
}

const at = (url: string) => FakeRelay.all.filter((relay) => relay.url === url);
const flush = () => act(() => vi.advanceTimersByTimeAsync(0));

/** Find the subscription on `relay` that asks for `kind`. */
function sub(relay: FakeRelay, kind: number) {
  const found = relay.subscriptions.find((s) => s.filters.some((f) => f.kinds?.includes(kind)));
  if (!found) throw new Error(`no subscription for kind ${kind} on ${relay.url}`);
  return found;
}

function send(relay: FakeRelay, kind: number, events: Event[]) {
  const s = sub(relay, kind);
  act(() => {
    events.forEach((e) => s.onevent(e));
    s.oneose();
  });
}

describe("FollowingFeed", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeRelay.all = [];
  });
  afterEach(() => vi.useRealTimers());

  it("reads people from their own write relays and shows each post once", async () => {
    const pool = new RelayPool({ makeRelay: (url) => new FakeRelay(url) as unknown as Relay });
    const our = new FakeRelay(OUR);
    FakeRelay.all = [our];
    our.succeed();
    pool.setMain(OUR, our as unknown as Relay);
    const { unmount } = render(
      <FollowingFeed
        pool={pool}
        ourUrl={OUR}
        pubkey={ME}
        readRelays={[OUR]}
        trusted={[OUR, B, C]}
        onAllow={() => {}}
        handles={new Map()}
        followListEvent={null}
        followListLoaded={false}
      />,
    );
    await flush();
    expect(screen.getByText("Loading who you follow…")).toBeInTheDocument();

    unmount();
    const { rerender } = render(
      <FollowingFeed
        pool={pool}
        ourUrl={OUR}
        pubkey={ME}
        readRelays={[OUR]}
        trusted={[OUR, B, C]}
        onAllow={() => {}}
        handles={new Map()}
        followListEvent={event(ME, 3, [
          ["p", RIYA],
          ["p", KABIR],
          ["p", "not a key"],
        ])}
        followListLoaded={true}
      />,
    );
    void rerender;
    await flush();
    expect(sub(our, 10002).filters[0].authors).toEqual([RIYA, KABIR]);

    // Riya's list sends us to B; Kabir's to our relay and C. An older list for Riya is ignored.
    send(our, 10002, [
      event(RIYA, 10002, [["r", "ws://localhost:8001", "write"]], "", 2000),
      event(RIYA, 10002, [["r", "ws://localhost:8009", "write"]], "", 1500),
      event(KABIR, 10002, [
        ["r", OUR],
        ["r", C],
      ]),
    ]);
    await flush();

    // One socket per relay, each asked once for everyone who writes there.
    expect(at(B)).toHaveLength(1);
    expect(at(C)).toHaveLength(1);
    expect(at("ws://localhost:8009/")).toHaveLength(0);
    at(B)[0].succeed();
    at(C)[0].succeed();
    await flush();
    expect(sub(at(B)[0], 1).filters[0].authors).toEqual([RIYA]);
    expect(sub(at(C)[0], 1).filters[0].authors).toEqual([KABIR]);
    expect(sub(our, 1).filters[0].authors).toEqual([KABIR]);

    // Kabir's post arrives from both our relay and C, Riya's only from B.
    const kabirPost = event(KABIR, 1, [], "Quiz moved to LHC-2");
    const riyaPost = event(RIYA, 1, [], "Rooftop at 9", 900);
    send(our, 1, [kabirPost]);
    send(at(C)[0], 1, [kabirPost]);
    send(at(B)[0], 1, [riyaPost, event(KABIR, 1, [], "Not asked for here")]);

    expect(screen.getAllByText("Quiz moved to LHC-2")).toHaveLength(1);
    expect(screen.getByText("Rooftop at 9")).toBeInTheDocument();
    expect(screen.queryByText("Not asked for here")).not.toBeInTheDocument();
    // Riya's post never came through our relay, so it says where it's from.
    expect(screen.getByText("via localhost:8001")).toBeInTheDocument();
    expect(screen.getAllByText(/^via /)).toHaveLength(1);
  });

  it("still shows posts when one of the relays is down", async () => {
    const pool = new RelayPool({ makeRelay: (url) => new FakeRelay(url) as unknown as Relay });
    const our = new FakeRelay(OUR);
    our.succeed();
    pool.setMain(OUR, our as unknown as Relay);
    render(
      <FollowingFeed
        pool={pool}
        ourUrl={OUR}
        pubkey={ME}
        readRelays={[OUR]}
        trusted={[OUR, B, C]}
        onAllow={() => {}}
        handles={new Map()}
        followListEvent={event(ME, 3, [
          ["p", RIYA],
          ["p", KABIR],
        ])}
      />,
    );
    await flush();
    send(our, 10002, [event(RIYA, 10002, [["r", B]]), event(KABIR, 10002, [["r", C]])]);
    await flush();
    at(B)[0].fail();
    at(C)[0].succeed();
    await flush();
    send(at(C)[0], 1, [event(KABIR, 1, [], "Mess closed tonight")]);
    expect(screen.getByText("Mess closed tonight")).toBeInTheDocument();
  });

  it("says so when you follow nobody", async () => {
    const pool = new RelayPool({ makeRelay: (url) => new FakeRelay(url) as unknown as Relay });
    const our = new FakeRelay(OUR);
    our.succeed();
    pool.setMain(OUR, our as unknown as Relay);
    render(
      <FollowingFeed
        pool={pool}
        ourUrl={OUR}
        pubkey={ME}
        readRelays={[OUR]}
        trusted={[OUR, B, C]}
        onAllow={() => {}}
        handles={new Map()}
        followListEvent={null}
      />,
    );
    expect(screen.getByText(/You don't follow anyone yet/)).toBeInTheDocument();
    vi.useRealTimers();
  });

  it("asks before reading from a relay you didn't add", async () => {
    const pool = new RelayPool({ makeRelay: (url) => new FakeRelay(url) as unknown as Relay });
    const our = new FakeRelay(OUR);
    our.succeed();
    pool.setMain(OUR, our as unknown as Relay);
    const allowed: string[] = [];
    const followEvent = event(ME, 3, [["p", RIYA]]);
    const feed = () => (
      <FollowingFeed
        pool={pool}
        ourUrl={OUR}
        pubkey={ME}
        readRelays={[OUR]}
        trusted={[OUR, ...allowed]}
        onAllow={(url) => allowed.push(url)}
        handles={new Map()}
        followListEvent={followEvent}
      />
    );
    const { rerender } = render(feed());
    await flush();
    send(our, 10002, [
      event(RIYA, 10002, [
        ["r", "wss://tracker.example"],
        ["r", "ws://tracker.example:7777"],
      ]),
    ]);
    await flush();

    // Nothing opened there yet; Riya is looked for on our relay meanwhile.
    expect(at("wss://tracker.example/")).toHaveLength(0);
    expect(sub(our, 1).filters[0].authors).toEqual([RIYA]);
    // ws:// to another computer is skipped entirely, so only one question.
    expect(screen.getAllByRole("group")).toHaveLength(1);
    expect(screen.getByText(/1 person you follow posts on/)).toHaveTextContent("tracker.example");
    expect(screen.getByText(/will see your IP address/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(allowed).toEqual(["wss://tracker.example/"]);
    rerender(feed());
    await flush();
    expect(at("wss://tracker.example/")).toHaveLength(1);
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
  });

  it("hides posts immediately when unfollowed via followListEvent update", async () => {
    const pool = new RelayPool({ makeRelay: (url) => new FakeRelay(url) as unknown as Relay });
    const our = new FakeRelay(OUR);
    FakeRelay.all = [our];
    our.succeed();
    pool.setMain(OUR, our as unknown as Relay);

    const initialList = event(ME, 3, [["p", KABIR]], "", 100);
    const onToggleFollow = vi.fn();
    const { rerender } = render(
      <FollowingFeed
        pool={pool}
        ourUrl={OUR}
        pubkey={ME}
        readRelays={[OUR]}
        trusted={[OUR]}
        onAllow={() => {}}
        handles={new Map()}
        followListEvent={initialList}
        onToggleFollow={onToggleFollow}
      />,
    );
    await flush();
    send(our, 10002, []);
    await flush();
    send(our, 1, [event(KABIR, 1, [], "Kabir update")]);
    expect(screen.getByText("Kabir update")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Unfollow/ }));
    expect(onToggleFollow).toHaveBeenCalledWith(KABIR);

    const updatedList = event(ME, 3, [], "", 101);
    rerender(
      <FollowingFeed
        pool={pool}
        ourUrl={OUR}
        pubkey={ME}
        readRelays={[OUR]}
        trusted={[OUR]}
        onAllow={() => {}}
        handles={new Map()}
        followListEvent={updatedList}
        onToggleFollow={onToggleFollow}
      />,
    );
    expect(screen.queryByText("Kabir update")).not.toBeInTheDocument();
    expect(screen.getByText(/You don't follow anyone yet/)).toBeInTheDocument();
  });
});
