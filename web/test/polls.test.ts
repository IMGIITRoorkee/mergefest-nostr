import { act, renderHook, waitFor } from "@testing-library/react";
import type { Event, Relay } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import { usePollResults } from "../src/lib/polls";
import { FakeRelay } from "./fakeRelay";

afterEach(() => vi.unstubAllGlobals());

function response(voters: number) {
  return Response.json({ voters, counts: { a: voters }, selected: ["a"] });
}

it("refreshes after a vote mid-request and after reconnecting", async () => {
  let finish!: (value: Response) => void;
  const fetch = vi
    .fn()
    .mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce(response(502))
    .mockResolvedValueOnce(response(503));
  vi.stubGlobal("fetch", fetch);
  const first = new FakeRelay();
  const { result, rerender, unmount } = renderHook(
    (relay: FakeRelay) => usePollResults(relay as unknown as Relay, "poll", "me"),
    { initialProps: first },
  );
  const sub = first.subscriptions[0];
  expect(sub.filters).toEqual([{ kinds: [1018], "#e": ["poll"], limit: 0 }]);
  sub.oneose();
  expect(fetch.mock.calls[0][0]).toBe("/api/polls/poll/results?pubkey=me");
  sub.onevent({} as Event);
  sub.onevent({} as Event);
  await act(async () => {
    finish(response(500));
  });
  await waitFor(() => expect(result.current.results?.voters).toBe(502));
  expect(fetch).toHaveBeenCalledTimes(2);
  const next = new FakeRelay();
  rerender(next);
  expect(sub.closed).toBe(true);
  next.subscriptions[0].oneose();
  await waitFor(() => expect(result.current.results?.voters).toBe(503));
  unmount();
  expect(next.subscriptions[0].closed).toBe(true);
});
