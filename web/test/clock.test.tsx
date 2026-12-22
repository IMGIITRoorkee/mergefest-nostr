import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import App from "../src/App";
import { clockWarning, nowSeconds, offsetFromDate } from "../src/lib/clock";
import { newSecretKey, saveSecretKey } from "../src/lib/keys";
import { FakeRelay } from "./fakeRelay";

vi.mock("nostr-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("nostr-tools")>()),
  Relay: (await import("./fakeRelay")).FakeRelay,
}));

// The relay's clock. Every test keeps it here and moves the computer's clock instead.
const RELAY_TIME = Date.UTC(2026, 11, 20, 4, 0, 0);
const MINUTE = 60_000;

/** The relay (port 8000) answers the information document with its own time in Date. */
function relayAnswers(url: string) {
  if (url.endsWith("/api/admin/reports")) return new Response(null, { status: 403 });
  if (url.includes(":8000")) {
    return Response.json(
      { limitation: { max_limit: 500 } },
      { headers: { Date: new Date(RELAY_TIME).toUTCString() } },
    );
  }
  return Response.json({ names: {} });
}

/** Open the app with the computer's clock at `computerTime`, signed in and connected. */
async function openApp(computerTime: number) {
  vi.useFakeTimers({ now: computerTime });
  saveSecretKey(newSecretKey());
  render(<App />);
  await act(async () => FakeRelay.latest.succeed());
  await act(() => vi.advanceTimersByTimeAsync(0));
}

async function post(text: string) {
  fireEvent.change(screen.getByLabelText("New post"), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Post" }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  return FakeRelay.latest.published.find((event) => event.content === text);
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(relayAnswers));
  FakeRelay.all = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("with the relay answering", () => {
  it("warns about a fast clock and dates posts by the relay's clock", async () => {
    await openApp(RELAY_TIME + 20 * MINUTE);
    expect(screen.getByText(/Your clock is 20 minutes fast\./)).toBeInTheDocument();
    const sent = await post("Quiz on Friday");
    expect(sent?.created_at).toBe(RELAY_TIME / 1000);
  });

  it("warns about a slow clock and dates posts by the relay's clock", async () => {
    await openApp(RELAY_TIME - 21 * MINUTE);
    expect(screen.getByText(/Your clock is 21 minutes slow\./)).toBeInTheDocument();
    const sent = await post("Mess closed tonight");
    expect(sent?.created_at).toBe(RELAY_TIME / 1000);
  });

  it("says nothing about a correct clock", async () => {
    await openApp(RELAY_TIME);
    expect(screen.queryByText(/Your clock is/)).not.toBeInTheDocument();
    const sent = await post("Hello");
    expect(sent?.created_at).toBe(RELAY_TIME / 1000);
  });

  it("says nothing about a clock just under two minutes off", async () => {
    await openApp(RELAY_TIME + 2 * MINUTE - 1000);
    expect(screen.queryByText(/Your clock is/)).not.toBeInTheDocument();
  });

  it("keeps counting from the relay's time as time passes", async () => {
    await openApp(RELAY_TIME + 20 * MINUTE);
    await act(() => vi.advanceTimersByTimeAsync(90_000));
    expect(nowSeconds()).toBe(RELAY_TIME / 1000 + 90);
  });
});

it("uses the computer's clock when the relay doesn't answer", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes(":8000")) {
        throw new TypeError("Failed to fetch");
      }
      return relayAnswers(url);
    }),
  );
  const computerTime = RELAY_TIME + 20 * MINUTE;
  await openApp(computerTime);
  expect(screen.queryByText(/Your clock is/)).not.toBeInTheDocument();
  const sent = await post("Anyone there?");
  expect(sent?.created_at).toBe(computerTime / 1000);
});

describe("offsetFromDate", () => {
  it("compares the middle of the relay's second with the middle of the request", () => {
    const date = new Date(RELAY_TIME).toUTCString();
    expect(offsetFromDate(date, RELAY_TIME - 1000, RELAY_TIME + 1000)).toBe(500);
  });

  it("gives up on a missing or broken Date", () => {
    expect(offsetFromDate(null, 0, 0)).toBeNull();
    expect(offsetFromDate("yesterday-ish", 0, 0)).toBeNull();
  });
});

describe("clockWarning", () => {
  it.each([
    [0, null],
    [-2 * MINUTE, null],
    [2 * MINUTE + 1000, "Your clock is 2 minutes slow."],
    [-21 * MINUTE, "Your clock is 21 minutes fast."],
    [-119 * MINUTE, "Your clock is 119 minutes fast."],
    [330 * MINUTE, "Your clock is 5 hours 30 minutes slow."],
    [-48 * 60 * MINUTE, "Your clock is 48 hours fast."],
  ])("for an offset of %i ms says %s", (offset, words) => {
    expect(clockWarning(offset)).toBe(words);
  });
});
