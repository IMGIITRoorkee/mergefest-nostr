import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Event } from "nostr-tools";
import App from "../src/App";
import { newSecretKey, saveSecretKey } from "../src/lib/keys";
import { FakeRelay } from "./fakeRelay";

vi.mock("nostr-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("nostr-tools")>()),
  Relay: (await import("./fakeRelay")).FakeRelay,
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/api/admin/reports")) return new Response(null, { status: 403 });
    return Response.json({ names: {} });
  });
  FakeRelay.all = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function post(content: string): Event {
  const created_at = Math.floor(Date.now() / 1000);
  return { id: content, pubkey: "a".repeat(64), created_at, kind: 1, tags: [], content, sig: "" };
}

it("keeps the posts and the draft through a drop, then adds what was missed", async () => {
  saveSecretKey(newSecretKey());
  render(<App />);
  await act(async () => FakeRelay.latest.succeed());
  expect(screen.queryByText("Review reports")).not.toBeInTheDocument();
  const quiz = post("Quiz on Friday");
  act(() => {
    FakeRelay.latest.subscriptions[0].onevent(quiz);
    FakeRelay.latest.subscriptions[0].oneose();
  });
  fireEvent.change(screen.getByLabelText("New post"), { target: { value: "My draft" } });

  await act(async () => FakeRelay.latest.drop());
  expect(screen.getByRole("img", { name: "Disconnected from the relay" })).toBeInTheDocument();
  expect(screen.getByText("Quiz on Friday")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Post" })).toBeDisabled();

  await act(() => vi.advanceTimersByTimeAsync(1000));
  await act(async () => FakeRelay.latest.succeed());
  act(() => {
    FakeRelay.latest.subscriptions[0].onevent(post("Movie night"));
    FakeRelay.latest.subscriptions[0].onevent(quiz);
    FakeRelay.latest.subscriptions[0].oneose();
  });
  expect(screen.getByRole("img", { name: "Connected to the relay" })).toBeInTheDocument();
  expect(screen.getAllByText("Quiz on Friday")).toHaveLength(1);
  expect(screen.getByText("Movie night")).toBeInTheDocument();
  expect(screen.getByLabelText("New post")).toHaveValue("My draft");
  expect(screen.getByRole("button", { name: "Post" })).toBeEnabled();
});

it("opens the notice check when the page is opened from a printed code", async () => {
  const { finalizeEvent, generateSecretKey } = await import("nostr-tools");
  const { noticeLink } = await import("../src/lib/noticeCode");
  vi.useRealTimers();
  const notice = finalizeEvent(
    { kind: 1, created_at: 1765000000, tags: [], content: "Mid-sem on Monday" },
    generateSecretKey(),
  );
  const link = await noticeLink(notice, window.location.origin);
  window.history.replaceState(null, "", new URL(link.url).hash);
  render(<App />);
  expect(await screen.findByRole("heading", { name: /Can't tell/ })).toBeInTheDocument();
  expect(screen.getByText("Mid-sem on Monday")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Open Chaupal" }));
  expect(window.location.hash).toBe("");
  expect(screen.queryByText("Mid-sem on Monday")).not.toBeInTheDocument();
});
