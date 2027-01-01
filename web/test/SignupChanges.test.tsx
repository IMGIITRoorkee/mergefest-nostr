import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Registration } from "../src/components/Registration";
import { SignupChanges } from "../src/components/SignupChanges";
import { newSecretKey } from "../src/lib/keys";
import { describeChange, describeDetails, detailsOf } from "../src/lib/signups";

// 18 and 19 December 2026, 5 pm in Roorkee.
const FRIDAY = { start: "1797593400", end: "", place: "LHC 101" };
const SATURDAY = { start: "1797679800", end: "1797687000", place: "LHC 204" };
const SUNDAY = { start: "1797766200", end: "", place: "LHC 301" };
const WORKSHOP = "31923:club:lab";
const seat = { revision: 3, seated: true, position: 0, available: 0 };
const moved = {
  ...seat,
  workshop: WORKSHOP,
  changed: { title: "Robotics workshop", old: FRIDAY, new: SATURDAY },
};

type Body = { action: string; [key: string]: unknown };
let bodies: Body[];
let answer: (body: Body) => unknown;

beforeEach(() => {
  bodies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      const reply = answer(body);
      if (reply instanceof Error) throw reply;
      return { ok: true, json: async () => reply };
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const actions = () => bodies.map((body) => body.action);
const line = (text: string) => text.replace(/\s/g, " ");
const shown = () => line(screen.getByRole("status").textContent ?? "");

function mount() {
  const handles = new Map([["club", "robotics"]]);
  return render(<SignupChanges secret={newSecretKey()} handles={handles} />);
}

it("describes the old and new time and place", () => {
  expect(line(describeChange(moved.changed))).toBe(
    "Robotics workshop moved: Fri, 18 Dec, 2026, 5:00 pm, LHC 101 → Sat, 19 Dec, 2026, 5:00 pm – 7:00 pm, LHC 204",
  );
  expect(
    line(describeChange({ title: "", old: { ...FRIDAY, removed: true }, new: FRIDAY })),
  ).toMatch(/^An event you signed up for is back: Fri, 18 Dec/);
  expect(describeDetails({ start: "soon", end: "", place: "LHC 101" })).toBe("LHC 101");
  expect(describeDetails({})).toBe("");
});

it("reads the details from the event's own tags", () => {
  const tags = [["d", "lab"], ["start", "10"], ["end", "5"], ["location"], ["location", " LHC "]];
  expect(detailsOf(tags)).toEqual({ start: "10", end: "5", place: " LHC " });
});

it("saves the details it showed, then the message goes", async () => {
  let changes = [moved];
  answer = ({ action }) => {
    if (action === "seen") changes = [];
    return { changes };
  };
  mount();
  fireEvent.click(await screen.findByText("Got it"));
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(actions()).toEqual(["changes", "seen", "changes"]);
  expect(bodies[1]).toEqual({ action: "seen", workshop: WORKSHOP, seen: SATURDAY });
});

it("gives up the seat from the message", async () => {
  let changes = [moved];
  answer = ({ action }) => {
    if (action === "leave") changes = [];
    return { changes };
  };
  mount();
  fireEvent.click(await screen.findByText("Give up seat"));
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(bodies[1]).toEqual({ action: "leave", workshop: WORKSHOP, revision: 3 });
});

it("keeps the message and says so when Got it fails", async () => {
  answer = ({ action }) => (action === "seen" ? new Error("offline") : { changes: [moved] });
  mount();
  fireEvent.click(await screen.findByText("Got it"));
  expect(await screen.findByText(/didn't go through/)).toBeVisible();
  expect(screen.getByText("Got it")).toBeEnabled();
});

it("tells people on the waitlist, and about removed events", async () => {
  answer = () => ({
    changes: [
      { ...moved, seated: false, position: 2 },
      { workshop: "31923:club:quiz", removed: true, old: FRIDAY },
    ],
  });
  mount();
  expect(await screen.findByText("Leave waitlist")).toBeVisible();
  expect(shown()).toContain(
    "This event was removed: @robotics, Fri, 18 Dec, 2026, 5:00 pm, LHC 101",
  );
  expect(screen.queryByText("Give up seat")).toBeNull();
  fireEvent.click(screen.getAllByText("Got it")[1]);
  await waitFor(() =>
    expect(bodies[1]).toEqual({ action: "seen", workshop: "31923:club:quiz", seen: null }),
  );
});

it("checks again when the app comes back into view, and not while hidden", async () => {
  let changes: unknown[] = [];
  answer = () => ({ changes });
  mount();
  await waitFor(() => expect(actions()).toEqual(["changes"]));
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  act(() => void document.dispatchEvent(new window.Event("visibilitychange")));
  changes = [moved];
  visibility.mockRestore();
  expect(screen.queryByRole("status")).toBeNull();
  act(() => void document.dispatchEvent(new window.Event("visibilitychange")));
  expect(await screen.findByText(/Robotics workshop moved/)).toBeVisible();
  expect(actions()).toEqual(["changes", "changes"]);
});

it("shows the message on the card, and a newer change that arrives meanwhile", async () => {
  let receive: (event: { data: string }) => void = () => {};
  vi.stubGlobal(
    "WebSocket",
    class {
      set onmessage(callback: typeof receive) {
        receive = callback;
      }
      close() {}
    },
  );
  const status = { ...seat, changed: moved.changed };
  answer = ({ action }) => (action === "ticket" ? { ...status, ticket: "private" } : {});
  render(
    <Registration secret={newSecretKey()} workshop={WORKSHOP} capacity="1" details={SATURDAY} />,
  );
  fireEvent.click(await screen.findByText("Got it"));
  const newer = { ...status, changed: { ...status.changed, old: SATURDAY, new: SUNDAY } };
  act(() => receive({ data: JSON.stringify(newer) }));
  await waitFor(() => expect(screen.getByText("Got it")).toBeEnabled());
  expect(bodies[1]).toEqual({ action: "seen", workshop: WORKSHOP, seen: SATURDAY });
  expect(shown()).toContain("LHC 204 → Sun, 20 Dec, 2026, 5:00 pm, LHC 301");
});

it("joins with the details on the card", async () => {
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  answer = () => ({ revision: 0, seated: false, position: 0, available: 1, ticket: "private" });
  render(
    <Registration secret={newSecretKey()} workshop={WORKSHOP} capacity="1" details={FRIDAY} />,
  );
  fireEvent.click(await screen.findByText("Sign up"));
  await waitFor(() => expect(actions()).toEqual(["ticket", "join", "ticket"]));
  expect(bodies[1]).toEqual({ action: "join", workshop: WORKSHOP, revision: 0, seen: FRIDAY });
});
