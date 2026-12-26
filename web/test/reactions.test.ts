import { type Relay, verifyEvent } from "nostr-tools";
import { AbstractRelay } from "nostr-tools/abstract-relay";
import { expect, it, vi } from "vitest";
import { createReactionManager } from "../src/lib/reactions";
import { FakeRelay } from "./fakeRelay";

it("retries a live subscription after a relay CLOSED without a visibility change", async () => {
  vi.useFakeTimers();
  const requests: Array<[string, string, { "#e": string[] }]> = [];
  const socket = {
    onopen: () => {},
    onmessage: null as ((event: MessageEvent) => void) | null,
    send(data: string) {
      const frame = JSON.parse(data);
      if (frame[0] === "REQ") requests.push(frame);
    },
    close() {},
  };
  const relay = new AbstractRelay("ws://relay.test", {
    verifyEvent,
    websocketImplementation: function () {
      return socket;
    } as unknown as typeof WebSocket,
  });
  const manager = createReactionManager(relay as Relay, vi.fn());
  const reject = (id: string) => {
    socket.onmessage!(
      new MessageEvent("message", {
        data: JSON.stringify(["CLOSED", id, "rate-limited: too many subscriptions"]),
      }),
    );
  };

  try {
    const connecting = relay.connect();
    socket.onopen();
    await connecting;
    manager.sync(["post"], ["post"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toHaveLength(1);

    reject(requests[0][1]);
    expect(relay.connected).toBe(true);
    await vi.advanceTimersByTimeAsync(249);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(2);
    expect(requests[1][1]).not.toBe(requests[0][1]);
    expect(requests[1][2]).toEqual(requests[0][2]);

    reject(requests[1][1]);
    await vi.advanceTimersByTimeAsync(499);
    expect(requests).toHaveLength(2);
    manager.close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toHaveLength(2);
  } finally {
    manager.close();
    relay.close();
    vi.useRealTimers();
  }
});

it("removes live IDs from a queued backfill while keeping the other IDs", () => {
  vi.useFakeTimers();
  const relay = new FakeRelay();
  relay.connected = true;
  const manager = createReactionManager(relay as unknown as Relay, vi.fn());
  const initialBatch = Array.from({ length: 200 }, (_, i) => `post-${i}`);
  const allIds = [...initialBatch, "now-visible", "still-offscreen"];

  try {
    manager.sync(allIds, []);
    vi.advanceTimersByTime(100);
    expect(relay.subscriptions).toHaveLength(1);
    expect(relay.subscriptions[0].filters[0]["#e"]).toEqual(initialBatch);

    manager.sync(allIds, ["now-visible"]);
    vi.advanceTimersByTime(100);
    expect(relay.subscriptions).toHaveLength(2);
    expect(relay.subscriptions[1].filters[0]["#e"]).toEqual(["now-visible"]);

    relay.subscriptions[0].oneose();
    expect(relay.subscriptions).toHaveLength(3);
    expect(relay.subscriptions[2].filters[0]["#e"]).toEqual(["still-offscreen"]);
  } finally {
    manager.close();
    vi.useRealTimers();
  }
});
