import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Relay } from "nostr-tools";
import App from "../src/App";
import { Registration } from "../src/components/Registration";
import { checkClock, clockWarning, nowSeconds, offsetFromDate } from "../src/lib/clock";
import { publishFollowUpdate } from "../src/lib/followList";
import { newSecretKey, publicKeyOf, saveSecretKey } from "../src/lib/keys";
import { noticeTemplate } from "../src/lib/notices";
import { RelayPool } from "../src/lib/pool";
import { FakeRelay } from "./fakeRelay";

vi.mock("nostr-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("nostr-tools")>()),
  Relay: (await import("./fakeRelay")).FakeRelay,
}));

// The relay's clock. Every test keeps it here and moves the computer's clock instead.
const RELAY_TIME = Date.UTC(2026, 11, 20, 4, 0, 0);
const MINUTE = 60_000;

/** The relay (port 8000) answers the information document with its own time in Date. */
async function relayAnswers(url: string) {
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

describe("signed out", () => {
  /** Press Join, and return how many seconds from the relay's time the request was dated. */
  async function pressJoin() {
    const fetched = vi.mocked(fetch);
    fireEvent.change(screen.getByLabelText(/^Handle/), { target: { value: "meera" } });
    fireEvent.click(screen.getByRole("button", { name: "Join" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    const call = fetched.mock.calls.find(([url]) => String(url).endsWith("/api/join"));
    const token = new Headers(call?.[1]?.headers).get("Authorization")!.replace("Nostr ", "");
    return JSON.parse(atob(token)).created_at - RELAY_TIME / 1000;
  }

  it("warns about a fast clock and dates the request to join by the relay's clock", async () => {
    vi.useFakeTimers({ now: RELAY_TIME + 20 * MINUTE });
    render(<App />);
    await act(async () => FakeRelay.latest.succeed());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText(/Your clock is 20 minutes fast\./)).toBeInTheDocument();
    expect(await pressJoin()).toBe(0);
  });

  it("finds out the relay's time before joining, even if we aren't connected yet", async () => {
    vi.useFakeTimers({ now: RELAY_TIME + 20 * MINUTE });
    render(<App />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(await pressJoin()).toBe(0);
  });
});

describe("other things we sign, with the computer's clock 20 minutes fast", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ now: RELAY_TIME + 20 * MINUTE });
    await checkClock("ws://localhost:8000");
  });

  it("dates the request to sign up for a workshop by the relay's clock", async () => {
    const fetched = vi.mocked(fetch);
    render(
      <Registration
        secret={newSecretKey()}
        workshop="31923:club:lab"
        capacity="1"
        details={{ start: "2000000000", end: "", place: "LHC 101" }}
      />,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    const call = fetched.mock.calls.find(([url]) => String(url).endsWith("/api/registrations"));
    const token = new Headers(call?.[1]?.headers).get("Authorization")!.replace("Nostr ", "");
    expect(JSON.parse(atob(token)).created_at).toBe(RELAY_TIME / 1000);
  });

  it("dates the follow list by the relay's clock", async () => {
    const url = "ws://localhost:8000/";
    const secretKey = newSecretKey();
    const relay = new FakeRelay(url);
    relay.connected = true;
    const pool = new RelayPool();
    pool.setMain(url, relay as unknown as Relay);
    const update = publishFollowUpdate({
      pool,
      readUrls: [url],
      writeUrls: [url],
      pubkey: publicKeyOf(secretKey),
      secretKey,
      localEvent: null,
      targetPubkey: "a".repeat(64),
      follow: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    relay.subscriptions[0].oneose();
    expect((await update).created_at).toBe(RELAY_TIME / 1000);
  });

  it("dates a long notice by the relay's clock", () => {
    const notice = noticeTemplate({ title: "Fees", summary: "", content: "Due Friday" }, "fees");
    expect(notice.created_at).toBe(RELAY_TIME / 1000);
    expect(notice.tags).toContainEqual(["published_at", String(RELAY_TIME / 1000)]);
  });
});

describe("when the computer's clock is put right", () => {
  const warning = () => screen.queryByText(/Your clock is/);

  it.each([
    [
      "the tab is shown again",
      () => act(async () => void document.dispatchEvent(new Event("visibilitychange"))),
    ],
    ["a few seconds pass", () => act(() => vi.advanceTimersByTimeAsync(5000))],
  ])("notices when %s", async (_, wait) => {
    await openApp(RELAY_TIME + 20 * MINUTE);
    expect(warning()).toBeInTheDocument();
    vi.setSystemTime(RELAY_TIME);
    await wait();
    expect(warning()).not.toBeInTheDocument();
    const sent = await post("Fixed my clock");
    expect(sent?.created_at).toBe(RELAY_TIME / 1000);
  });

  it("asks once for each change, and not while nothing changes", async () => {
    await openApp(RELAY_TIME + 20 * MINUTE);
    vi.setSystemTime(RELAY_TIME);
    vi.mocked(fetch).mockClear();
    await act(() => vi.advanceTimersByTimeAsync(10 * MINUTE));
    const asked = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes(":8000"));
    expect(asked).toHaveLength(1);
  });
});

describe("checkClock", () => {
  const answer = (time: number) =>
    Response.json({}, { headers: { Date: new Date(time).toUTCString() } });

  beforeEach(() => {
    vi.useFakeTimers({ now: RELAY_TIME + 20 * MINUTE });
  });

  it("keeps what it knows when a later check gets no answer", async () => {
    await checkClock("ws://relay.test");
    expect(nowSeconds()).toBe(RELAY_TIME / 1000 + 20 * 60);
    vi.stubGlobal("fetch", async () => answer(RELAY_TIME));
    await checkClock("ws://relay.test");
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Failed to fetch")));
    await checkClock("ws://relay.test");
    expect(nowSeconds()).toBe(RELAY_TIME / 1000);
  });

  it("ignores an old answer that comes after a newer one", async () => {
    let answerFirst: (response: Response) => void = () => {};
    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (answerFirst = resolve)));
    const first = checkClock("ws://relay.test");
    vi.stubGlobal("fetch", async () => answer(RELAY_TIME));
    await checkClock("ws://relay.test");
    answerFirst(answer(RELAY_TIME + 5 * MINUTE));
    await first;
    expect(nowSeconds()).toBe(RELAY_TIME / 1000);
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
