import { act, fireEvent, render, screen } from "@testing-library/react";
import { getPublicKey, verifyEvent, type Relay } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import { Composer } from "../src/components/Composer";
import { Feed } from "../src/components/Feed";
import { storedKeySigner } from "../src/lib/signer";
import { publicKeyOf, newSecretKey } from "../src/lib/keys";
import { FakeRelay } from "./fakeRelay";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("limits options, validates IST closing time and keeps the draft on rejection", async () => {
  const key = newSecretKey();
  const relay = new FakeRelay();
  const publish = vi.spyOn(relay, "publish").mockRejectedValueOnce(new Error("Refused"));
  render(
    <Composer
      relay={relay as unknown as Relay}
      signer={storedKeySigner(key)}
      pubkey={publicKeyOf(key)}
      secretKey={key}
      connected
    />,
  );
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const fill = (name: string, value: string) =>
    fireEvent.change(screen.getByLabelText(name), { target: { value } });
  click("Poll");
  expect(screen.queryByLabelText("Remove option 1")).toBeNull();
  for (let i = 2; i < 10; i++) click("+ Add option");
  expect(screen.getByText("+ Add option")).toBeDisabled();
  for (let i = 10; i > 2; i--) click("Remove option " + i);
  fill("Question", "Lunch? #food");
  fill("Option 1", "Rice");
  fill("Option 2", "Paneer");
  fireEvent.click(screen.getByLabelText("Allow multiple choices"));
  fill("Closes at (IST)", "2000-01-02T12:00");
  click("Publish poll");
  expect(screen.getByRole("alert")).toHaveTextContent("future");
  expect(publish).not.toHaveBeenCalled();
  fill("Closes at (IST)", "2090-01-02T12:00");
  click("Publish poll");
  await screen.findByText("Refused");
  click("Note");
  click("Poll");
  expect(screen.getByLabelText("Option 2")).toHaveValue("Paneer");
  await act(async () => {
    click("Publish poll");
  });
  const [event] = relay.published;
  expect(verifyEvent(event)).toBe(true);
  expect(event.kind).toBe(1068);
  expect(event.tags).toEqual([
    ["option", "1", "Rice"],
    ["option", "2", "Paneer"],
    ["relay", relay.url],
    ["polltype", "multiplechoice"],
    ["endsAt", String(Date.parse("2090-01-02T06:30Z") / 1000)],
    ["t", "food"],
  ]);
  expect(screen.getByLabelText("Question")).toHaveValue("");
});

it("publishes multiple choices and switches to final results without interaction", async () => {
  vi.useFakeTimers({ now: 1800000000000 });
  const key = newSecretKey();
  const relay = new FakeRelay();
  relay.connected = true;
  const snapshot = (voters: number) =>
    Response.json({ counts: { a: voters, b: voters }, voters, selected: [] });
  let pollCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith("/api/polls/")) {
        return pollCalls++ === 0 ? snapshot(0) : snapshot(2);
      }
      return Response.json({ tags: [] });
    }),
  );
  render(
    <Feed
      relay={relay as unknown as Relay}
      handles={new Map()}
      signer={storedKeySigner(key)}
      currentPubkey={getPublicKey(key)}
      secretKey={key}
      connected
    />,
  );
  act(() => {
    const feed = relay.subscriptions[0];
    feed.onevent({
      id: "p",
      kind: 1068,
      created_at: 1799999900,
      pubkey: "a".repeat(64),
      sig: "",
      content: "Lunch? https://example.org/menu",
      tags: [
        ["option", "a", "Rice"],
        ["option", "b", "Tofu"],
        ["polltype", "multiplechoice"],
        ["endsAt", "1800000002"],
      ],
    });
    feed.oneose();
  });
  await act(async () => {
    relay.subscriptions[1].oneose();
  });
  const link = screen.getByRole("link", { name: "https://example.org/menu" });
  expect(link).toHaveAttribute("href", "https://example.org/menu");
  expect(
    link.compareDocumentPosition(screen.getByRole("group", { name: /Lunch/ })) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.getByText(/public on Nostr/)).toBeVisible();
  for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
  fireEvent.click(screen.getByRole("button", { name: "Vote" }));
  expect(relay.published[0].tags).toEqual([
    ["e", "p"],
    ["response", "a"],
    ["response", "b"],
  ]);
  expect(relay.published[0].kind).toBe(1018);
  expect(verifyEvent(relay.published[0])).toBe(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(screen.getByText(/Final results/)).toBeVisible();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Vote" })).toBeNull();
  expect(screen.getAllByText("2 (100%)")).toHaveLength(2);
  expect(relay.subscriptions[1].closed).toBe(true);
});
