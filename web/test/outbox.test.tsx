import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { Event, Relay } from "nostr-tools";
import { useOutboxFeed } from "../src/lib/outbox";
import { RelayPool } from "../src/lib/pool";
import { FakeRelay } from "./fakeRelay";

const OUR = "ws://localhost:8000/";
const B = "ws://localhost:8001/";
const C = "ws://localhost:8002/";
const RIYA = "2".repeat(64);
const KABIR = "3".repeat(64);

let n = 0;
function event(pubkey: string, kind: number, tags: string[][], content = ""): Event {
  n += 1;
  return {
    id: `${n}`.padStart(64, "0"),
    pubkey,
    created_at: 1000 + n,
    kind,
    tags,
    content,
    sig: "",
  };
}

const at = (url: string) => FakeRelay.all.filter((relay) => relay.url === url);
const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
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

function setup(follows: string[], trusted: string[]) {
  const pool = new RelayPool({ makeRelay: (url) => new FakeRelay(url) as unknown as Relay });
  const our = new FakeRelay(OUR);
  our.succeed();
  pool.setMain(OUR, our as unknown as Relay);
  const hook = renderHook(
    ({ follows, trusted }) => useOutboxFeed(follows, { pool, ourUrl: OUR, lookIn: [OUR], trusted }),
    { initialProps: { follows, trusted } },
  );
  return { pool, our, ...hook };
}

describe("useOutboxFeed", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeRelay.all = [];
  });

  it("reads each person from their trusted write relays, one REQ per relay", async () => {
    const { our, result } = setup([RIYA, KABIR], [OUR, B]);
    await flush();
    send(our, 10002, [event(RIYA, 10002, [["r", B]]), event(KABIR, 10002, [["r", B, "write"]])]);
    await flush();
    expect(at(B)).toHaveLength(1);
    at(B)[0].succeed();
    await flush();
    expect(at(B)[0].subscriptions).toHaveLength(1);
    expect(sub(at(B)[0], 1).filters[0].authors).toEqual([RIYA, KABIR]);
    expect(result.current.loaded).toBe(false);

    const post = event(RIYA, 1, [], "Rooftop at 9");
    send(at(B)[0], 1, [post, post]);
    expect(result.current.loaded).toBe(true);
    expect(result.current.items).toEqual([post]);
    expect(result.current.seenOn[post.id]).toEqual([B]);
    expect(result.current.untrusted.size).toBe(0);
  });

  it("reports relays you haven't allowed, and reads those people from our relay", async () => {
    const { our, result, rerender } = setup([RIYA], [OUR]);
    await flush();
    send(our, 10002, [event(RIYA, 10002, [["r", C]])]);
    await flush();
    expect(at(C)).toHaveLength(0);
    expect(result.current.untrusted).toEqual(new Map([[C, [RIYA]]]));
    expect(sub(our, 1).filters[0].authors).toEqual([RIYA]);

    rerender({ follows: [RIYA], trusted: [OUR, C] });
    await flush();
    expect(at(C)).toHaveLength(1);
    expect(result.current.untrusted.size).toBe(0);
  });

  it("drops someone's posts once you unfollow them", async () => {
    const { our, result, rerender } = setup([RIYA, KABIR], [OUR]);
    await flush();
    send(our, 10002, []);
    await flush();
    send(our, 1, [event(RIYA, 1, [], "a"), event(KABIR, 1, [], "b")]);
    expect(result.current.items.map((e) => e.content)).toEqual(["b", "a"]);
    rerender({ follows: [KABIR], trusted: [OUR] });
    expect(result.current.items.map((e) => e.content)).toEqual(["b"]);
  });
});
