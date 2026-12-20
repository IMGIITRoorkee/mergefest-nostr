import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { finalizeEvent, getPublicKey, type Event } from "nostr-tools";
import App from "../src/App";
import { newSecretKey, saveSecretKey } from "../src/lib/keys";
import { resetPostStatus } from "../src/lib/postStatus";
import { FakeRelay } from "./fakeRelay";

vi.mock("nostr-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("nostr-tools")>()),
  Relay: (await import("./fakeRelay")).FakeRelay,
}));

const OUR = "ws://localhost:8000";
const B = "ws://localhost:8001/";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/api/admin/reports")) return new Response(null, { status: 403 });
    return Response.json({ names: {} });
  });
  FakeRelay.all = [];
  resetPostStatus();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const at = (url: string) => FakeRelay.all.filter((relay) => relay.url === url);
const ours = () => at(OUR)[at(OUR).length - 1];
const flush = () => act(() => vi.advanceTimersByTimeAsync(0));

function relayList(secretKey: Uint8Array, urls: string[], created_at: number): Event {
  return finalizeEvent(
    { kind: 10002, created_at, tags: urls.map((url) => ["r", url]), content: "" },
    secretKey,
  );
}

/** Logged in, with a relay list saved in this browser earlier: our relay and relay B. */
async function start() {
  const secretKey = newSecretKey();
  const pubkey = getPublicKey(secretKey);
  saveSecretKey(secretKey);
  const list = relayList(secretKey, ["ws://localhost:8000/", B], 2000);
  localStorage.setItem(`chaupal:relay-list:${pubkey}`, JSON.stringify(list));
  const { unmount } = render(<App />);
  await act(async () => ours().succeed());
  await flush();
  at(B)[0].succeed();
  await flush();
  return { secretKey, list, unmount };
}

it("shows a post that only reached other relays, with its status, until our relay has it", async () => {
  await start();

  // Our relay goes down; relay B is still up.
  await act(async () => ours().drop());
  fireEvent.change(screen.getByLabelText("New post"), { target: { value: "Mess closed tonight" } });
  fireEvent.click(screen.getByRole("button", { name: "Post" }));
  await flush();

  // The composer clears, and the post is shown even though the campus feed can't have it.
  expect(screen.getByLabelText("New post")).toHaveValue("");
  expect(at(B)[0].published.map((e) => e.content)).toEqual(["Mess closed tonight"]);
  const pending = screen.getByRole("region", { name: "Not on the campus relay yet" });
  expect(pending).toHaveTextContent("Mess closed tonight");
  expect(pending).toHaveTextContent("Sent to 1 of 2 relays");
  expect(pending).toHaveTextContent("ws://localhost:8000/: offline");
  expect(screen.getByRole("button", { name: "Retry the failed relay" })).toBeInTheDocument();

  // Our relay comes back: the same post is sent to it, and the note goes once it's taken.
  await act(() => vi.advanceTimersByTimeAsync(1000));
  await act(async () => ours().succeed());
  await flush();
  expect(ours().published.map((e) => e.content)).toContain("Mess closed tonight");
  expect(
    screen.queryByRole("region", { name: "Not on the campus relay yet" }),
  ).not.toBeInTheDocument();
});

it("still shows a post our relay hasn't taken after a reload", async () => {
  const { unmount } = await start();
  await act(async () => ours().drop());
  fireEvent.change(screen.getByLabelText("New post"), { target: { value: "Still here" } });
  fireEvent.click(screen.getByRole("button", { name: "Post" }));
  await flush();

  // Reload. Our relay is back but refuses it this time, so it must still be shown.
  unmount();
  resetPostStatus();
  FakeRelay.all = [];
  render(<App />);
  ours().answer = { refuse: "error: database is busy" };
  await act(async () => ours().succeed());
  await flush();
  const pending = screen.getByRole("region", { name: "Not on the campus relay yet" });
  expect(pending).toHaveTextContent("Still here");
  expect(pending).toHaveTextContent("refused (error: database is busy)");
});

it("keeps the newer relay list that only relay B has, and gives it back to our relay", async () => {
  const { secretKey, list } = await start();

  // Our relay only has an older list without relay B; B has the newer one.
  const older = relayList(secretKey, ["ws://localhost:8000/"], 1000);
  const subFor = (relay: FakeRelay) =>
    relay.subscriptions.find((s) => s.filters.some((f) => f.kinds?.includes(10002)))!;
  act(() => {
    subFor(ours()).onevent(older);
    subFor(ours()).oneose();
    subFor(at(B)[0]).onevent(list);
    subFor(at(B)[0]).oneose();
  });

  fireEvent.click(screen.getByRole("button", { name: "Relays" }));
  expect(screen.getByText(B)).toBeInTheDocument();
  // And our relay was sent the newer list when it connected.
  expect(ours().published.map((e) => e.id)).toContain(list.id);
});
