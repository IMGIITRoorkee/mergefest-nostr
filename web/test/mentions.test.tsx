import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { finalizeEvent, nip19, verifyEvent, type Relay } from "nostr-tools";
import { Composer } from "../src/components/Composer";
import { Feed } from "../src/components/Feed";
import { Post } from "../src/components/Post";
import { hashtagTags } from "../src/lib/hashtags";
import { newSecretKey, publicKeyOf, shortKey } from "../src/lib/keys";
import { mentionQuery, mentionTags, splitReferences } from "../src/lib/mentions";
import { FakeRelay } from "./fakeRelay";

const club = publicKeyOf(newSecretKey());
const department = publicKeyOf(newSecretKey());
const handles = new Map([
  [club, "quizclub"],
  [department, "maths-dept"],
]);
const code = `nostr:${nip19.nprofileEncode({ pubkey: club })}`;
const note = (content: string, tags: string[][] = [], created_at = 100) =>
  finalizeEvent({ kind: 1, content, tags, created_at }, newSecretKey());

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("NIP-27 text", () => {
  it("decodes all four reference types with and without the nostr scheme", () => {
    const id = "a".repeat(64);
    const codes = [
      nip19.npubEncode(club),
      nip19.nprofileEncode({ pubkey: club, relays: ["wss://relay.example"] }),
      nip19.noteEncode(id),
      nip19.neventEncode({ id, author: department }),
    ];
    for (const prefix of ["", "nostr:"]) {
      const text = codes.map((value) => `(${prefix}${value})`).join(" ");
      const parts = splitReferences(text);
      expect(
        parts.flatMap(({ reference }) => (reference ? [[reference.type, reference.key]] : [])),
      ).toEqual([
        ["profile", club],
        ["profile", club],
        ["event", id],
        ["event", id],
      ]);
      expect(parts.map(({ text }) => text).join("")).toBe(text);
    }
  });

  it("leaves broken checksums, truncated codes and unsupported types untouched", () => {
    for (const broken of [
      nip19.npubEncode("ab"),
      nip19.noteEncode("ab"),
      code.slice(0, -1),
      `${code}x`,
      "nostr:nprofile1qqqq",
      "nostr:note1broken",
      "nostr:nevent1oops",
      nip19.nsecEncode(newSecretKey()),
    ]) {
      expect(splitReferences(broken)).toEqual([{ text: broken }]);
    }
  });

  it("deduplicates people with reply tags and never makes event references into replies", () => {
    const content = `${code} ${code} nostr:${nip19.npubEncode(club)} nostr:${nip19.npubEncode(department)} nostr:${nip19.neventEncode({ id: "a".repeat(64), author: club })}`;
    expect(
      mentionTags(content, [
        ["e", "b".repeat(64), "", "root"],
        ["p", club],
      ]),
    ).toEqual([
      ["e", "b".repeat(64), "", "root"],
      ["p", club],
      ["p", department],
    ]);
    expect(mentionTags("thanks @quizclub")).toEqual([]);
  });

  it("ignores URLs and emails while keeping Hindi hashtags and nearby mentions", () => {
    const text = `https://example.org/@quiz#skip www.example.org/#skip mail#skip@example.org #skip@example.org https://example.org/${code} ${code}@example.org ${code} #हिंदी #Quiz`;
    expect(mentionTags(text)).toEqual([["p", club]]);
    expect(hashtagTags(text)).toEqual([
      ["t", "हिंदी"],
      ["t", "quiz"],
    ]);
    for (const value of [
      "https://example.org/@qu",
      "www.example.org/@qu",
      "mail@qu",
      "#tag@qu",
      "ftp://host/@qu",
    ])
      expect(mentionQuery(value, value.length)).toBeNull();
    expect(mentionQuery("नमस्ते @हिं", "नमस्ते @हिं".length)?.query).toBe("हिं");
  });

  it("uses current handles, marks outsiders and leaves plain handles alone", () => {
    const outsider = publicKeyOf(newSecretKey());
    const event = note(
      `thanks ${code} @maths-dept nostr:${nip19.npubEncode(outsider)} #Quiz nostr:npub1broken`,
    );
    const { rerender } = render(<Post event={event} handles={handles} />);
    expect(screen.getByRole("link", { name: "@quizclub" })).toHaveClass("mention");
    expect(screen.queryByRole("link", { name: "@maths-dept" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: shortKey(outsider) })).toHaveClass("unknown");
    expect(screen.getByRole("link", { name: "#Quiz" })).toHaveAttribute("href", "?tag=quiz");
    expect(screen.getByRole("article")).toHaveTextContent("nostr:npub1broken");
    rerender(<Post event={event} handles={new Map([[club, "renamed-club"]])} />);
    expect(screen.getByRole("link", { name: "@renamed-club" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "@quizclub" })).not.toBeInTheDocument();
  });

  it("links note and nevent codes and leaves a broken code readable", () => {
    const codes = [nip19.noteEncode("a".repeat(64)), nip19.neventEncode({ id: "b".repeat(64) })];
    render(
      <Post
        event={note(codes.map((value) => `nostr:${value}`).join(" ") + " nostr:nevent1broken")}
      />,
    );
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(
      codes.map((value) => `nostr:${value}`),
    );
    expect(screen.getByRole("article")).toHaveTextContent("nostr:nevent1broken");
  });
});

function composer() {
  const relay = new FakeRelay();
  const user = userEvent.setup();
  render(
    <Composer
      relay={relay as unknown as Relay}
      secretKey={newSecretKey()}
      connected
      handles={handles}
    />,
  );
  return { relay, user, box: screen.getByLabelText("New post") };
}

describe("mention autocomplete", () => {
  it("selects by keyboard and publishes signed content with unique p and hashtag tags", async () => {
    const { user, relay, box } = composer();
    await user.type(box, "thanks @qu{Enter}");
    expect(box).toHaveValue(`thanks ${code} `);
    await user.type(box, "and @qu{Tab}#Quiz");
    await user.click(screen.getByRole("button", { name: "Post" }));
    expect(relay.published).toHaveLength(1);
    expect(relay.published[0].content).toBe(`thanks ${code} and ${code} #Quiz`);
    expect(relay.published[0].tags).toEqual([
      ["p", club],
      ["t", "quiz"],
    ]);
    expect(verifyEvent(relay.published[0])).toBe(true);
  });

  it("supports arrows, Escape, mouse and touch", async () => {
    const { user, box } = composer();
    await user.type(box, "@");
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("option", { name: "@maths-dept" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await user.keyboard("{ArrowUp}{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.type(box, "qu");
    await user.click(screen.getByRole("option", { name: "@quizclub" }));
    expect(box).toHaveValue(`${code} `);
    await user.clear(box);
    await user.type(box, "@ma");
    const option = screen.getByRole("option", { name: "@maths-dept" });
    await user.pointer([
      { keys: "[TouchA>]", target: option },
      { keys: "[/TouchA]", target: option },
    ]);
    expect(box).toHaveValue(`nostr:${nip19.nprofileEncode({ pubkey: department })} `);
  });

  it("searches names and lets a Hindi IME commit without choosing or sending", async () => {
    const { relay, user, box } = composer();
    const profile = { ...note('{"name":"हिंदी मंडल"}'), kind: 0, pubkey: club };
    act(() => relay.subscriptions[0].onevent(profile));
    fireEvent.compositionStart(box);
    fireEvent.change(box, { target: { value: "नमस्ते @हिं", selectionStart: "नमस्ते @हिं".length } });
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true, keyCode: 229 });
    expect(relay.published).toHaveLength(0);
    expect(box).toHaveValue("नमस्ते @हिं");
    fireEvent.compositionEnd(box);
    expect(screen.getByRole("option", { name: "@quizclub हिंदी मंडल" })).toBeInTheDocument();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box).toHaveValue(`नमस्ते ${code} `);
    await user.clear(box);
    act(() =>
      relay.subscriptions[0].onevent({
        ...profile,
        created_at: 101,
        content: '{"name":"Quiz Society"}',
      }),
    );
    await user.type(box, "@soc");
    expect(screen.getByRole("option", { name: "@quizclub Quiz Society" })).toBeInTheDocument();
  });

  it("removes deleted mention tags and preserves surrounding text at the caret", async () => {
    const { user, box, relay } = composer();
    fireEvent.change(box, { target: { value: "thanks @qu today", selectionStart: 10 } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box).toHaveValue(`thanks ${code}  today`);
    await user.clear(box);
    await user.type(box, "thanks @quizclub #Quiz");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Post" }));
    expect(relay.published[0].tags).toEqual([["t", "quiz"]]);
  });

  it("does not suggest in emails or URLs", async () => {
    const { user, box } = composer();
    for (const text of ["someone@qu", "https://example.org/@qu", "www.example.org/#@qu"]) {
      await user.clear(box);
      await user.type(box, text);
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    }
  });
});

describe("Mentions feed", () => {
  it("uses a live #p filter for history, pagination, reconnects and account changes", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 2 } }));
    const relay = new FakeRelay();
    relay.connected = true;
    const view = (r: FakeRelay, key = club) => (
      <Feed relay={r as unknown as Relay} handles={handles} currentPubkey={key} />
    );
    const { rerender, unmount } = render(view(relay));
    await act(async () => {});
    const original = relay.subscriptions[0];
    act(() => {
      original.onevent(note("unrelated"));
      original.oneose();
    });
    fireEvent.click(screen.getByRole("tab", { name: "Mentions" }));
    expect(original.closed).toBe(true);
    expect(screen.queryByText("unrelated")).not.toBeInTheDocument();
    const sub = relay.subscriptions.find((s) => !s.closed && s.filters[0]["#p"])!;
    expect(sub.filters).toEqual([
      { kinds: [1], limit: 200, "#p": [club] },
      { kinds: [0], limit: 0 },
      { kinds: [5], limit: 0 },
    ]);
    act(() => sub.oneose());
    expect(screen.getByText("No mentions yet.")).toBeInTheDocument();
    act(() => sub.onevent(note("live mention", [["p", club]], 200)));
    expect(screen.getByText("live mention")).toBeInTheDocument();
    const reconnected = new FakeRelay();
    reconnected.connected = true;
    rerender(view(reconnected));
    expect(sub.closed).toBe(true);
    expect(reconnected.subscriptions[0].filters[0]).toMatchObject({ "#p": [club], since: 140 });
    rerender(view(reconnected, department));
    const fresh = reconnected.subscriptions.find(
      (s) => !s.closed && s.filters[0]["#p"]?.[0] === department,
    )!;
    expect(fresh.filters[0].since).toBeUndefined();
    expect(screen.queryByText("live mention")).not.toBeInTheDocument();
    act(() => {
      fresh.onevent(note("older 1", [["p", department]], 100));
      fresh.onevent(note("older 2", [["p", department]], 90));
      fresh.oneose();
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Load older posts" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Load older posts" }));
    const page = reconnected.subscriptions.find((s) => !s.closed && s.filters[0].until === 90)!;
    expect(
      page.filters.every(
        (filter) => filter["#p"]?.[0] === department && filter.kinds?.join() === "1",
      ),
    ).toBe(true);
    unmount();
    expect(page.closed).toBe(true);
  });
});

it("keeps dotted handle suggestions through selection", async () => {
  const user = userEvent.setup();
  const relay = new FakeRelay();
  render(
    <Composer
      relay={relay as unknown as Relay}
      secretKey={newSecretKey()}
      connected
      handles={new Map([[department, "maths.dept"]])}
    />,
  );
  await user.type(screen.getByLabelText("New post"), "@maths.");
  expect(screen.getByRole("option", { name: "@maths.dept" })).toBeInTheDocument();
  await user.keyboard("{Enter}");
  expect(screen.getByLabelText("New post")).toHaveValue(
    `nostr:${nip19.nprofileEncode({ pubkey: department })} `,
  );
});

it("loads 1,000 members in bounded shared batches and finds a name in the last batch", async () => {
  const user = userEvent.setup();
  const relay = new FakeRelay();
  const members = new Map(
    Array.from({ length: 1000 }, (_, i) => [i.toString(16).padStart(64, "0"), `member${i}`]),
  );
  const props = {
    relay: relay as unknown as Relay,
    secretKey: newSecretKey(),
    connected: true,
    handles: members,
  };
  const first = render(<Composer {...props} />);
  const second = render(<Composer {...props} />);
  expect(relay.subscriptions).toHaveLength(2);
  const template = note("");
  for (const sub of relay.subscriptions) {
    expect(relay.subscriptions.filter((item) => !item.closed).length).toBeLessThanOrEqual(2);
    expect(sub.filters[0].authors).toHaveLength(100);
    expect(sub.filters[0].limit).toBe(100);
    expect(
      new TextEncoder().encode(JSON.stringify(["REQ", "profiles", ...sub.filters])).length,
    ).toBeLessThan(65536);
    act(() => {
      for (const key of sub.filters[0].authors!) {
        sub.onevent({
          ...template,
          content: JSON.stringify({
            name: key === [...members.keys()].at(-1) ? "Campus Astronomy" : "Member",
          }),
          kind: 0,
          pubkey: key,
        });
      }
    });
    act(() => sub.oneose());
    expect(sub.closed).toBe(true);
  }
  expect(relay.subscriptions).toHaveLength(10);
  const box = screen.getAllByLabelText("New post")[1];
  await user.type(box, "@Astronomy");
  expect(screen.getByRole("option", { name: "@member999 Campus Astronomy" })).toBeInTheDocument();
  first.unmount();
  expect(relay.subscriptions.every((sub) => sub.closed)).toBe(true);
  second.unmount();
  expect(relay.subscriptions.every((sub) => sub.closed)).toBe(true);
});

it("renders a web link, mention and hashtag together without parsing inside the URL", () => {
  const url = "https://example.org/@quizclub#schedule";
  render(<Post event={note(`Visit ${url}, thanks ${code}! #Quiz`)} handles={handles} />);
  expect(screen.getByRole("link", { name: url })).toHaveAttribute("href", url);
  expect(screen.getByRole("link", { name: url })).toHaveAttribute("rel", "noopener noreferrer");
  expect(screen.getByRole("link", { name: "@quizclub" })).toHaveAttribute("href", code);
  expect(screen.getByRole("link", { name: "#Quiz" })).toHaveAttribute("href", "?tag=quiz");
  expect(screen.queryByRole("link", { name: "#schedule" })).not.toBeInTheDocument();
  expect(document.querySelector("a a")).toBeNull();
});

it("advances after CLOSED and cancels pending batches when the last composer unmounts", () => {
  const relay = new FakeRelay();
  const members = new Map(
    Array.from({ length: 500 }, (_, i) => [i.toString(16).padStart(64, "0"), `member${i}`]),
  );
  const props = {
    relay: relay as unknown as Relay,
    handles: members,
    secretKey: newSecretKey(),
    connected: true,
  };
  const first = render(<Composer {...props} />);
  const second = render(<Composer {...props} />);
  expect(relay.subscriptions).toHaveLength(2);
  const closed = relay.subscriptions[0];
  act(() => closed.onclose?.());
  expect(closed.closed).toBe(true);
  expect(relay.subscriptions).toHaveLength(3);
  expect(relay.subscriptions.filter((sub) => !sub.closed)).toHaveLength(2);
  first.unmount();
  expect(relay.subscriptions.filter((sub) => !sub.closed)).toHaveLength(2);
  second.unmount();
  expect(relay.subscriptions.every((sub) => sub.closed)).toBe(true);
  act(() => relay.subscriptions.forEach((sub) => sub.oneose()));
  expect(relay.subscriptions).toHaveLength(3);
});
