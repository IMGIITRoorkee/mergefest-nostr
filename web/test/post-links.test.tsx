import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, type Event } from "nostr-tools";
import App from "../src/App";
import { Post } from "../src/components/Post";
import { postIdFromLink, postLink } from "../src/lib/post-links";
import { RELAY_URL } from "../src/lib/relay";
import { saveSecretKey } from "../src/lib/keys";
import { FakeRelay } from "./fakeRelay";

vi.mock("nostr-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("nostr-tools")>()),
  Relay: (await import("./fakeRelay")).FakeRelay,
}));

const key = generateSecretKey();
const otherKey = generateSecretKey();
const actualPubkey = getPublicKey(key);
const otherPubkey = getPublicKey(otherKey);
const note = finalizeEvent({ kind: 1, created_at: 1, tags: [], content: "An old notice" }, key);
const other = finalizeEvent(
  { kind: 1, created_at: 2, tags: [], content: "Another notice" },
  otherKey,
);
const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  FakeRelay.all = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/.well-known/nostr.json"))
      return Response.json({ names: { actual: actualPubkey, other: otherPubkey } });
    if (url.endsWith("/api/members")) return Response.json({ members: [] });
    return Response.json({ limitation: { max_limit: 500 } });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  window.history.replaceState(null, "", "/");
});

function openCode(code: string) {
  window.history.replaceState(null, "", "/?post=" + encodeURIComponent(code));
  render(<App />);
}

function codeFor(event: Event, author = event.pubkey) {
  return nip19.neventEncode({ id: event.id, author, relays: ["wss://untrusted.invalid"], kind: 1 });
}

function setClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
}

async function connect() {
  await act(async () => FakeRelay.latest.succeed());
  return FakeRelay.latest;
}

describe("post links", () => {
  it("encodes the post, author and relay and preserves the app deployment path", () => {
    window.history.replaceState(null, "", "/preview/chaupal/?tag=quiz#old");
    const url = new URL(postLink(note, "wss://campus.example/relay")!);
    expect(url.origin).toBe(window.location.origin);
    expect(url.pathname).toBe("/preview/chaupal/");
    expect(url.hash).toBe("");
    expect([...url.searchParams.keys()]).toEqual(["post"]);
    const code = url.searchParams.get("post")!;
    expect(nip19.decode(code)).toEqual({
      type: "nevent",
      data: { id: note.id, author: note.pubkey, relays: ["wss://campus.example/relay"], kind: 1 },
    });
    expect(postIdFromLink(code)).toBe(note.id);
  });

  it("rejects malformed codes, other entities and non-post event kinds", () => {
    expect(postIdFromLink("")).toBeNull();
    expect(postIdFromLink("nevent1broken")).toBeNull();
    expect(postIdFromLink(nip19.npubEncode(actualPubkey))).toBeNull();
    expect(postIdFromLink(nip19.noteEncode(note.id))).toBeNull();
    expect(postIdFromLink(nip19.neventEncode({ id: note.id, kind: 7 }))).toBeNull();
    expect(postIdFromLink(nip19.neventEncode({ id: note.id }))).toBe(note.id);
  });

  it("copies the permalink and shows Copied briefly", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard(writeText);
    render(<Post event={note} relayUrl={RELAY_URL} />);
    const button = screen.getByRole("button", { name: "Copy link" });
    button.focus();
    await act(async () => fireEvent.click(button));
    expect(button).toHaveFocus();
    expect(writeText).toHaveBeenCalledWith(postLink(note, RELAY_URL));
    expect(screen.getByRole("button", { name: "Copied" })).toBeEnabled();
    expect(button).toHaveFocus();
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByRole("button", { name: "Copy link" })).toBeEnabled();
  });

  it("shows a selectable link when the clipboard is blocked", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("clipboard blocked"));
    setClipboard(writeText);
    render(<Post event={note} relayUrl={RELAY_URL} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    const input = await screen.findByRole("textbox", { name: "Copy this link by hand" });
    expect(input).toHaveValue(postLink(note, RELAY_URL));
    expect(input).toHaveAttribute("readonly");
    input.focus();
    expect((input as HTMLInputElement).selectionEnd).toBe((input as HTMLInputElement).value.length);
  });
});

describe("opening a shared post", () => {
  it("requests an old note by exact ID and displays the real signer and profile despite forged hints", async () => {
    openCode(codeFor(note, otherPubkey));
    expect(screen.getByText("Still loading\u2026")).toBeInTheDocument();
    const relay = await connect();
    expect(relay.url).toBe(RELAY_URL);
    const request = relay.subscriptions[0];
    expect(request.filters).toEqual([{ ids: [note.id], kinds: [1], limit: 1 }]);
    act(() => request.onevent(other));
    expect(screen.queryByText(other.content)).not.toBeInTheDocument();
    act(() => request.onevent({ ...JSON.parse(JSON.stringify(note)), sig: "0".repeat(128) }));
    expect(screen.getByText("Still loading\u2026")).toBeInTheDocument();
    act(() => {
      request.onevent(note);
      request.oneose();
    });
    expect(screen.getByText(note.content)).toBeInTheDocument();
    expect(screen.getByText("@actual")).toBeInTheDocument();
    expect(screen.getByLabelText("verified")).toBeInTheDocument();
    expect(screen.queryByText("@other")).not.toBeInTheDocument();
    expect(screen.queryByText(other.content)).not.toBeInTheDocument();
    const profileRequest = relay.subscriptions[1];
    expect(profileRequest.filters).toEqual([{ kinds: [0], authors: [actualPubkey], limit: 1 }]);
    const forgedProfile = finalizeEvent(
      { kind: 0, created_at: 2, tags: [], content: JSON.stringify({ name: "Wrong author" }) },
      otherKey,
    );
    const profile = finalizeEvent(
      { kind: 0, created_at: 2, tags: [], content: JSON.stringify({ name: "Correct author" }) },
      key,
    );
    act(() => {
      profileRequest.onevent(forgedProfile);
      profileRequest.onevent(profile);
    });
    expect(screen.getByText("Correct author")).toBeInTheDocument();
    expect(screen.queryByText("Wrong author")).not.toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(1);
  });

  it("distinguishes a broken link from an absent post without querying the broken code", async () => {
    openCode("nevent1bad");
    expect(screen.getByText("This link is broken.")).toBeInTheDocument();
    const relay = await connect();
    expect(relay.subscriptions).toHaveLength(0);
  });

  it("remains loading until EOSE and then reports a missing post", async () => {
    openCode(codeFor(note));
    const relay = await connect();
    expect(screen.getByText("Still loading\u2026")).toBeInTheDocument();
    expect(screen.queryByText("This post isn't on the relay.")).not.toBeInTheDocument();
    act(() => relay.subscriptions[0].oneose());
    expect(screen.getByText("This post isn't on the relay.")).toBeInTheDocument();
  });

  it("retries a timed-out lookup instead of claiming that the post is missing", async () => {
    vi.useFakeTimers();
    openCode(codeFor(note));
    const relay = await connect();
    const first = relay.subscriptions[0];
    act(() => vi.advanceTimersByTime(60_000));
    expect(first.closed).toBe(true);
    expect(relay.subscriptions[1].filters).toEqual(first.filters);
    act(() => first.oneose());
    expect(screen.getByText("Still loading\u2026")).toBeInTheDocument();
  });

  it("shows only the shared note to signed-in members and restores the feed on return", async () => {
    saveSecretKey(key);
    openCode(codeFor(note));
    const relay = await connect();
    act(() => {
      relay.subscriptions[0].onevent(note);
      relay.subscriptions[0].oneose();
    });
    expect(screen.getByText(note.content)).toBeInTheDocument();
    expect(screen.queryByLabelText("New post")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit profile" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: /Back to feed/ }));
    expect(window.location.search).toBe("");
    expect(screen.getByLabelText("New post")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit profile" })).toBeInTheDocument();
  });

  it("returns to the feed with the browser back button after opening a permalink", async () => {
    window.history.replaceState(null, "", "/?tag=quiz");
    render(<App />);
    const relay = await connect();
    const feed = relay.subscriptions[0];
    act(() => {
      feed.onevent(note);
      feed.oneose();
    });
    const permalink = document.querySelector<HTMLAnchorElement>(".post-permalink")!;
    expect(permalink.href).toBe(postLink(note, RELAY_URL));
    const openReactions = () =>
      relay.subscriptions.filter((sub) => !sub.closed && sub.filters[0].kinds?.includes(7));
    await waitFor(() => expect(openReactions()).toHaveLength(1));
    const feedReactions = openReactions()[0];
    fireEvent.click(permalink);
    expect(window.location.search).toContain("?post=nevent1");
    expect(new URLSearchParams(window.location.search).get("tag")).toBe("quiz");
    expect(feed.closed).toBe(false);
    expect(feedReactions.closed).toBe(true);
    expect(screen.getByRole("link", { name: /Back to feed/ })).toBeInTheDocument();
    const shared = relay.subscriptions.find((sub) => sub.filters[0].ids?.includes(note.id))!;
    act(() => {
      shared.onevent(note);
      shared.oneose();
    });
    await waitFor(() => expect(openReactions()).toHaveLength(1));
    const sharedReactions = openReactions()[0];
    act(() => window.history.back());
    await waitFor(() => expect(window.location.search).toBe("?tag=quiz"));
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: /Back to feed/ })).not.toBeInTheDocument(),
    );
    expect(
      relay.subscriptions.some(
        (sub) =>
          !sub.closed && sub.filters.some((filter) => filter.kinds?.includes(1) && !filter.ids),
      ),
    ).toBe(true);
    expect(sharedReactions.closed).toBe(true);
    await waitFor(() => expect(openReactions()).toHaveLength(1));
  });
});

it("lets a signed-in member like and unlike a shared post", async () => {
  saveSecretKey(otherKey);
  openCode(codeFor(note));
  const relay = await connect();
  act(() => {
    relay.subscriptions[0].onevent(note);
    relay.subscriptions[0].oneose();
  });
  fireEvent.click(screen.getByRole("button", { name: "Like (0)" }));
  await screen.findByRole("button", { name: "Unlike (1)" });
  expect(relay.published[0].kind).toBe(7);
  expect(relay.published[0].tags).toContainEqual(["e", note.id]);
  fireEvent.click(screen.getByRole("button", { name: "Unlike (1)" }));
  await screen.findByRole("button", { name: "Like (0)" });
  expect(relay.published).toHaveLength(1);
});

it("the feed link uses history minus one and retains the previously loaded posts", async () => {
  window.history.replaceState(null, "", "/?tag=quiz");
  render(<App />);
  const relay = await connect();
  const feed = relay.subscriptions[0];
  act(() => {
    feed.onevent(note);
    feed.onevent(other);
    feed.oneose();
  });
  fireEvent.click(document.querySelector<HTMLAnchorElement>(".post-permalink")!);
  const postHistoryLength = window.history.length;
  fireEvent.click(screen.getByRole("link", { name: /Back to feed/ }));
  await waitFor(() => expect(window.location.search).toBe("?tag=quiz"));
  await waitFor(() => expect(screen.queryByRole("link", { name: /Back to feed/ })).toBeNull());
  expect(screen.getByText(note.content)).toBeVisible();
  expect(screen.getByText(other.content)).toBeVisible();
  expect(window.history.length).toBe(postHistoryLength);
  expect(feed.closed).toBe(false);
});
