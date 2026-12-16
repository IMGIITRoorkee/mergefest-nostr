import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { Relay } from "nostr-tools";
import { useHandles } from "../src/lib/handles";
import { FakeRelay } from "./fakeRelay";

const QUIZ = "a".repeat(64);
const MEERA = "b".repeat(64);

const fetchMock = vi.fn<() => Promise<Response>>();
const newRelay = () => new FakeRelay() as unknown as Relay;

/** Start the hook before the first connection, and wait for its first fetch. */
async function start() {
  const hook = renderHook(({ relay }) => useHandles(relay), {
    initialProps: { relay: null as Relay | null },
  });
  await act(async () => {});
  return hook;
}

describe("useHandles", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["the server can't be reached", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["the server answers with an error", async () => new Response("", { status: 500 })],
    ["the answer isn't JSON", async () => new Response("<html>")],
    ["the answer has no names", async () => Response.json({})],
  ])("keeps the last handles when %s, then takes the next good list", async (_, failure) => {
    fetchMock.mockResolvedValueOnce(Response.json({ names: { quizclub: QUIZ } }));
    const { result, rerender } = await start();
    expect(result.current.handles).toEqual(new Map([[QUIZ, "quizclub"]]));

    fetchMock.mockImplementationOnce(failure);
    await act(async () => rerender({ relay: newRelay() }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.handles).toEqual(new Map([[QUIZ, "quizclub"]]));

    fetchMock.mockResolvedValueOnce(Response.json({ names: { meera: MEERA } }));
    await act(async () => rerender({ relay: newRelay() }));
    expect(result.current.handles).toEqual(new Map([[MEERA, "meera"]]));
  });

  it("gets the handles after connecting if the page loaded while the server was down", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { result, rerender } = await start();
    expect(result.current.handles.size).toBe(0);

    fetchMock.mockResolvedValueOnce(Response.json({ names: { quizclub: QUIZ } }));
    await act(async () => rerender({ relay: newRelay() }));
    expect(result.current.handles).toEqual(new Map([[QUIZ, "quizclub"]]));
  });
});
