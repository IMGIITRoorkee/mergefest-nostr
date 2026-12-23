import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { finalizeEvent, verifyEvent, type Event, type Relay } from "nostr-tools";
import { Composer } from "../src/components/Composer";
import { Feed } from "../src/components/Feed";
import { Post } from "../src/components/Post";
import { newSecretKey } from "../src/lib/keys";
import { noticeTag, noticeTemplate, noticeBytes, MAX_NOTICE_BYTES } from "../src/lib/notices";
import { receivePost } from "../src/lib/posts";
import { signReport } from "../src/lib/reports";
import { FakeRelay } from "./fakeRelay";

afterEach(() => vi.unstubAllGlobals());

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

// NDKArticle.generateTags() from @nostr-dev-kit/ndk, signed with a disposable test key.
function article(key = newSecretKey()) {
  return finalizeEvent(
    {
      kind: 30023,
      created_at: 1725019260,
      content: "## Packing list\n\n- Pillow\n- Sheets",
      tags: [
        ["d", "docs:hostel"],
        ["title", "Hostel checklist"],
        ["summary", "What to pack"],
        ["image", "https://images.example/cover"],
        ["published_at", "1725019200"],
      ],
    },
    key,
  );
}

it("shows the author avatar but not the Nostr Dev Kit article cover and reports its address", async () => {
  const event = article();
  const picture = "https://images.example/avatar";
  const { container } = render(
    <Post event={event} profile={{ picture, createdAt: event.created_at }} />,
  );
  expect(container.querySelector(".avatar img")).toHaveAttribute("src", picture);
  expect(screen.getByText("Hostel checklist")).toBeVisible();
  expect(screen.getByText("What to pack")).toBeVisible();
  expect(container.querySelector("time")).toHaveAttribute(
    "datetime",
    new Date(1725019200000).toISOString(),
  );
  expect(screen.queryByText("Packing list")).toBeNull();
  expect(screen.queryByText("Edit")).toBeNull();
  await act(async () => {
    click("Read full notice");
    await vi.dynamicImportSettled();
  });
  expect(await screen.findByRole("heading", { name: "Packing list" })).toBeVisible();
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(Array.from(container.querySelectorAll("img"), (img) => img.src)).toEqual([picture]);
  expect(signReport(event, "spam", newSecretKey()).tags).toContainEqual([
    "a",
    "30023:" + event.pubkey + ":docs:hostel",
  ]);
});

it("keeps raw HTML, embeds, unsafe URLs and image requests out of preview and reading", async () => {
  const content = [
    "<script>alert(1)</script>",
    '<iframe src="https://bad.example"></iframe>',
    "<img src=x onerror=alert(1)>",
    "<svg onload=alert(1)></svg>",
    "[js](JaVaScRiPt:alert%281%29)",
    "[encoded](javascript&#58;alert%281%29)",
    "[data](data:text/html,bad)",
    "[file](file:///etc)",
    "[relative](/admin)",
    "[host](//bad.example)",
    "[login](https://user:pass@bad.example)",
    "![Map](https://bad.example/track)",
    "![](data:image/svg+xml,bad)",
    "[Rules](https://campus.example/rules)",
    "[Help](http://campus.example/)",
  ].join("\n\n");
  const relay = new FakeRelay();
  const { container } = render(
    <Composer relay={relay as unknown as Relay} secretKey={newSecretKey()} connected />,
  );
  click("Long notice");
  change("Title", "<img src=x>");
  change("Summary (optional)", "<b>Summary</b>");
  change("Notice (Markdown)", content);
  click("Preview");
  async function check() {
    expect(await screen.findByText("Map")).toBeVisible();
    expect(screen.getByText("[Image omitted]")).toBeVisible();
    expect(screen.getByText("<img src=x>")).toBeVisible();
    expect(screen.getByText("<b>Summary</b>")).toBeVisible();
    expect(container.querySelector("script, iframe, svg, img, b, [onerror]")).toBeNull();
    const links = screen.getAllByRole("link");
    expect(links.map((a) => a.textContent)).toEqual(["Rules", "Help"]);
    for (const link of links) {
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
      expect(link).toHaveAttribute("target", "_blank");
    }
  }
  await check();
  click("Write");
  expect(screen.getByLabelText("Notice (Markdown)")).toHaveValue(content);
  click("Publish notice");
  await screen.findByText("Post");
  const [event] = relay.published;
  expect(verifyEvent(event)).toBe(true);
  expect(event.kind).toBe(30023);
  expect(noticeTag(event, "published_at")).toBe(String(event.created_at));
  expect(noticeTag(event, "d")).toMatch(/^[0-9a-f]{32}$/);
  render(<Post event={event} />, { container });
  click("Read full notice");
  await check();
});

it("counts the whole signed frame in UTF-8 and keeps drafts on refusal", async () => {
  const relay = new FakeRelay();
  relay.answer = { refuse: "Try again" };
  const key = newSecretKey();
  render(<Composer relay={relay as unknown as Relay} secretKey={key} connected />);
  click("Long notice");
  change("Title", "News");
  const draft = { title: "News", summary: "", content: '🎓\n"Hello" #Campus' };
  const template = noticeTemplate(draft, "a".repeat(32));
  const frame = JSON.stringify(["EVENT", finalizeEvent(template, key)]);
  const size = new TextEncoder().encode(frame).length;
  expect(noticeBytes(template)).toBe(size);
  const full = draft.content + " ".repeat(MAX_NOTICE_BYTES - size);
  change("Notice (Markdown)", full + "!");
  expect(screen.getByText(/65,537 bytes \/ 64 KiB/)).toBeVisible();
  expect(screen.getByText("Publish notice")).toBeDisabled();
  change("Notice (Markdown)", full);
  click("Publish notice");
  expect(await screen.findByRole("alert")).toHaveTextContent("Try again");
  expect(screen.getByLabelText("Notice (Markdown)")).toHaveValue(full);
  expect(relay.published[0].tags).toContainEqual(["t", "campus"]);
});

it("replaces the author's card on edit and ignores late copies from another relay", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 500 } }));
  const key = newSecretKey();
  const original = article(key);
  const relay = new FakeRelay();
  relay.connected = true;
  const { container } = render(
    <Feed relay={relay as unknown as Relay} secretKey={key} handles={new Map()} />,
  );
  const sub = relay.subscriptions.find((s) => s.filters.some((f) => f.kinds?.includes(30023)))!;
  const newer = finalizeEvent(
    { kind: 1, created_at: original.created_at + 1, tags: [], content: "Hello" },
    newSecretKey(),
  );
  act(() => {
    sub.onevent(original);
    sub.onevent(newer);
    sub.oneose();
  });
  expect(container.querySelector("article")).toHaveTextContent("Hello");
  click("Edit");
  change("Title", "Packing update");
  change("Notice (Markdown)", "**Towels** #hostel");
  click("Save changes");
  await waitFor(() => expect(relay.published).toHaveLength(1));
  const [edit] = relay.published;
  expect(edit.created_at).toBeGreaterThan(original.created_at);
  for (const name of ["d", "published_at", "image"])
    expect(noticeTag(edit, name)).toBe(noticeTag(original, name));
  act(() => {
    sub.onevent(edit);
    sub.onevent(original);
  });
  expect(container.querySelectorAll("article")).toHaveLength(2);
  expect(container.querySelector("article")).toHaveTextContent("Packing update");
  expect(screen.getByText("Edited")).toBeVisible();
  click("Read full notice");
  expect(await screen.findByText("Towels")).toBeVisible();
});

it("falls back to plain text and keeps the received date when metadata is missing", async () => {
  const event = { ...article(), tags: [], content: "**Bring ID**" };
  const { container } = render(<Post event={event} />);
  expect(screen.getByText("Untitled notice")).toBeVisible();
  expect(await screen.findByText("Bring ID")).toBeVisible();
  expect(container.querySelector(".notice-excerpt strong")).toBeNull();
  const edit = noticeTemplate({ title: "Update", summary: "", content: "Bring ID" }, "new", event);
  expect(edit.tags).toContainEqual(["published_at", String(event.created_at)]);
  expect(edit.tags).toContainEqual(["d", ""]);
});

it("gives an edit a newer timestamp even if both saves happen in the same second", () => {
  const first = article();
  vi.useFakeTimers({ now: first.created_at * 1000 });
  try {
    const edit = noticeTemplate(
      { title: "Correction", summary: "", content: "Bring ID" },
      "unused",
      first,
    );
    expect(edit.created_at).toBe(first.created_at + 1);
    expect(edit.tags).toContainEqual(["published_at", noticeTag(first, "published_at")]);
  } finally {
    vi.useRealTimers();
  }
});

it("breaks ties by lowest id while keeping other authors and waiting posts separate", () => {
  const first = article();
  const differentAuthor = article();
  const low = { ...first, id: "0".repeat(64) };
  const feed = { shown: [] as Event[], waiting: [first] };
  const next = receivePost(feed, low, { hold: true });
  expect(next.waiting).toEqual([low]);
  expect(receivePost(next, first, { hold: true }).waiting).toEqual([low]);
  expect(receivePost(next, differentAuthor, { hold: true }).waiting).toHaveLength(2);
});
