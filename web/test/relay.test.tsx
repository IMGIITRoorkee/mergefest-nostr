import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { generateSecretKey, verifyEvent, type Relay } from "nostr-tools";
import { authenticate, useRelay } from "../src/lib/relay";
import { FakeRelay } from "./fakeRelay";

vi.mock("nostr-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("nostr-tools")>()),
  Relay: (await import("./fakeRelay")).FakeRelay,
}));

const start = () => renderHook(() => useRelay("ws://relay.test"));
const succeed = () => act(async () => FakeRelay.latest.succeed());
const fail = () => act(async () => FakeRelay.latest.fail());
const drop = () => act(async () => FakeRelay.latest.drop());
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** Check that the next attempt comes after exactly this long, and not before. */
async function expectRetryAfter(seconds: number) {
  const before = FakeRelay.all.length;
  await wait(seconds * 1000 - 1);
  expect(FakeRelay.all).toHaveLength(before);
  await wait(1);
  expect(FakeRelay.all).toHaveLength(before + 1);
}

describe("useRelay", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async () => Response.json({}));
    FakeRelay.all = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("connects immediately without a challenge", async () => {
    const key = generateSecretKey();
    const { result } = renderHook(() => useRelay("ws://relay.test", key));
    await succeed();
    expect(result.current.status).toBe("connected");
  });

  it("corrects a fast clock and requests the feed again only after AUTH", async () => {
    const server = Date.UTC(2026, 0, 1);
    vi.setSystemTime(server + 720000);
    vi.stubGlobal(
      "fetch",
      async () => new Response(null, { headers: { Date: new Date(server).toUTCString() } }),
    );
    let accept!: (message: string) => void;
    const fire = vi.fn();
    const relay = Object.assign(new FakeRelay(), {
      openSubs: new Map([["feed", { fire }]]),
      auth: () =>
        new Promise<string>((resolve) => {
          accept = resolve;
        }),
    }) as unknown as Relay;
    authenticate(relay, generateSecretKey());
    const event = await relay.onauth!({
      kind: 22242,
      created_at: 123,
      content: "",
      tags: [
        ["challenge", "test"],
        ["relay", relay.url],
      ],
    });
    expect(verifyEvent(event)).toBe(true);
    expect(event.created_at).toBe(server / 1000);
    expect(fire).not.toHaveBeenCalled();
    accept("");
    await Promise.resolve();
    expect(fire).toHaveBeenCalledOnce();
  });

  it("goes from connecting to connected, disconnected and back", async () => {
    const { result } = start();
    expect(result.current.status).toBe("connecting");
    expect(result.current.relay).toBeNull();

    await succeed();
    expect(result.current.status).toBe("connected");
    expect(result.current.relay).toBe(FakeRelay.all[0]);

    await drop();
    expect(result.current.status).toBe("disconnected");

    await wait(1000);
    expect(result.current.status).toBe("connecting");

    await succeed();
    expect(result.current.status).toBe("connected");
    expect(result.current.relay).toBe(FakeRelay.all[1]);
  });

  it("waits 1, 2, 4, 8, 16 and then always 30 seconds between attempts", async () => {
    const { result } = start();
    for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
      await fail();
      expect(result.current.status).toBe("disconnected");
      await expectRetryAfter(seconds);
      expect(result.current.status).toBe("connecting");
    }
  });

  it("starts again from 1 second after a successful connection", async () => {
    start();
    for (const seconds of [1, 2, 4]) {
      await fail();
      await expectRetryAfter(seconds);
    }
    await succeed();
    await drop();
    await expectRetryAfter(1);
    await fail();
    await expectRetryAfter(2);
  });

  it("keeps the old relay until there's a new one", async () => {
    const { result } = start();
    await succeed();
    await drop();
    expect(result.current.relay).toBe(FakeRelay.all[0]);
    await wait(1000);
    await fail();
    expect(result.current.relay).toBe(FakeRelay.all[0]);
  });

  it("shows an error until the first connection, and not after a later drop", async () => {
    const { result } = start();
    await fail();
    expect(result.current.error).toContain("Can't reach the relay");
    await wait(1000);
    expect(result.current.error).toContain("Can't reach the relay");
    await succeed();
    expect(result.current.error).toBe("");
    await drop();
    await wait(1000);
    await fail();
    expect(result.current.error).toBe("");
  });

  it("pings, to notice a connection that died silently", () => {
    start();
    expect(FakeRelay.latest.options.enablePing).toBe(true);
  });

  describe("when the component goes away", () => {
    it("closes a connected relay and doesn't reconnect", async () => {
      const { unmount } = start();
      await succeed();
      unmount();
      expect(FakeRelay.latest.closedByUs).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("leaves nothing running from before a reconnect", async () => {
      const { unmount } = start();
      await succeed();
      await drop();
      await wait(1000);
      await succeed();
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("cancels a retry it was waiting for", async () => {
      const { unmount } = start();
      await fail();
      expect(vi.getTimerCount()).toBe(1);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
      await wait(60_000);
      expect(FakeRelay.all).toHaveLength(1);
    });

    it.each([
      ["fails", fail],
      ["succeeds", succeed],
    ])("closes an attempt in progress, even if it then %s", async (_, finish) => {
      const { unmount } = start();
      unmount();
      expect(FakeRelay.latest.closedByUs).toBe(true);
      await finish();
      expect(vi.getTimerCount()).toBe(0);
      expect(FakeRelay.all).toHaveLength(1);
    });
  });
});
