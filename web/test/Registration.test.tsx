import { act, render, screen, fireEvent } from "@testing-library/react";
import { afterEach, it, expect, vi } from "vitest";
import { Registration } from "../src/components/Registration";
import { newSecretKey } from "../src/lib/keys";

afterEach(() => vi.unstubAllGlobals());

const open = { available: 1, position: 0, seated: false, revision: 0 };
const seated = { available: 0, position: 0, seated: true, revision: 1 };
const waiting = { ...seated, seated: false, position: 1 };

function mount(...replies: (typeof open | Error)[]) {
  const actions: string[] = [];
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    actions.push(JSON.parse(String(init.body)).action);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return { ok: true, json: async () => ({ ...reply, ticket: "private" }) };
  });
  vi.stubGlobal("fetch", fetch);
  let receive: (event: { data: string }) => void;
  vi.stubGlobal(
    "WebSocket",
    class {
      set onmessage(callback: typeof receive) {
        receive = callback;
      }
      close() {}
    },
  );
  render(
    <Registration
      secret={newSecretKey()}
      workshop="31923:club:lab"
      capacity="1"
      details={{ start: "2000000000", end: "", place: "LHC 101" }}
    />,
  );
  return {
    actions,
    push: (value: typeof open) => act(() => receive({ data: JSON.stringify(value) })),
  };
}

it("shows first in line after losing the last seat and promotes live after a dropout", async () => {
  const { push } = mount(open, waiting, waiting);
  const button = await screen.findByText("Sign up");
  expect(screen.getByText(/relay sees your public key/)).toBeVisible();
  fireEvent.click(button);
  expect(await screen.findByText("Waitlist position: 1")).toBeVisible();
  push(seated);
  expect(screen.getByText("You have a seat")).toBeVisible();
});

it("recovers a lost last-seat reply without repeating the join, then releases it", async () => {
  const { actions } = mount(open, new Error("lost"), seated, open, open);
  fireEvent.click(await screen.findByText("Sign up"));
  fireEvent.click(await screen.findByText("Give up seat"));
  expect(await screen.findByText("Sign up")).toBeVisible();
  expect(actions).toEqual(["ticket", "join", "ticket", "leave", "ticket"]);
});
