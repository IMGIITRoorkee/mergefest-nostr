import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import App from "../src/App";
import { newSecretKey, saveSecretKey } from "../src/lib/keys";
import { FakeRelay } from "./fakeRelay";

vi.mock("nostr-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("nostr-tools")>()),
  Relay: (await import("./fakeRelay")).FakeRelay,
}));

const QUIZ = "a".repeat(64);

beforeEach(() => {
  FakeRelay.all = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/members")
      return Response.json({ members: [{ handle: "quizclub", pubkey: QUIZ, role: "club" }] });
    if (url === "/.well-known/nostr.json") return Response.json({ names: { quizclub: QUIZ } });
    return new Response(null, { status: 404 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

async function open(search = "") {
  window.history.replaceState(null, "", "/" + search);
  render(<App />);
  await act(async () => {});
}
const connect = () => act(async () => FakeRelay.latest.succeed());
const link = (name: string) => fireEvent.click(screen.getByRole("link", { name }));
const button = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const directory = () => screen.queryByRole("heading", { name: "Directory" });
const posts = () =>
  FakeRelay.latest.subscriptions
    .filter((s) => !s.closed && s.filters[0].kinds?.includes(1))
    .at(-1)!;

it("shows a member's badge and asks the relay for only their posts", async () => {
  await open("?member=quizclub");
  expect(screen.queryByText("No such member.")).not.toBeInTheDocument();
  await connect();
  expect(posts().filters.map((filter) => filter.authors)).toEqual([[QUIZ], [QUIZ], undefined]);
  expect(screen.getByText("Club")).toBeInTheDocument();
});

it("says so when there's no such member", async () => {
  await open("?member=nobody");
  expect(screen.getByText("No such member.")).toBeInTheDocument();
});

it("moves between the directory and the header's other pages", async () => {
  saveSecretKey(newSecretKey());
  await open();
  await connect();
  button("Your key");
  link("Directory");
  expect(directory()).toBeInTheDocument();
  button("Relays");
  expect(directory()).not.toBeInTheDocument();
  link("Directory");
  expect(directory()).toBeInTheDocument();
  button("Edit profile");
  expect(directory()).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Close profile" })).toBeInTheDocument();
});

it("opens a hashtag from a member's page, even if you were on Following", async () => {
  saveSecretKey(newSecretKey());
  await open();
  await connect();
  button("Following");
  link("Directory");
  link("@quizclub");
  const created_at = Math.floor(Date.now() / 1000);
  act(() => {
    posts().onevent({
      id: "1",
      pubkey: QUIZ,
      created_at,
      kind: 1,
      tags: [],
      content: "#quiz",
      sig: "",
    });
    posts().oneose();
  });
  link("#quiz");
  expect(screen.getByRole("heading", { name: "#quiz" })).toBeInTheDocument();
});
