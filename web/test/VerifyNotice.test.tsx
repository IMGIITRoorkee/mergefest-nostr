import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { finalizeEvent, type Event } from "nostr-tools";
import { VerifyNotice } from "../src/components/VerifyNotice";
import { noticeLink, packEvent, toBase64Url } from "../src/lib/noticeCode";
import { saveHandles, saveRoles } from "../src/lib/savedMembers";
import { FakeRelay } from "./fakeRelay";
import { sampleText, secretKey, signedPost } from "./noticeText";
import { formatFullTime } from "../src/lib/posts";

const DAY = 24 * 60 * 60 * 1000;
const post = signedPost("गणित की मध्य सत्र परीक्षा सोमवार, 10 am, LHC.");

function saveList(ageMs: number, members = new Map([[post.pubkey, "maths"]])) {
  saveHandles(members, Date.now() - ageMs);
  saveRoles(new Map([[post.pubkey, "department" as const]]), Date.now() - ageMs);
}

async function hashFor(event: Event) {
  return new URL((await noticeLink(event, "https://chaupal.example")).url).hash;
}

async function show(hash: string, relay: FakeRelay | null = null) {
  render(<VerifyNotice hash={hash} relay={relay} onDone={() => {}} />);
  return screen.findByRole("status");
}

/** "Can't tell" must never look like "Real". */
function expectNotReal() {
  expect(screen.getByRole("heading")).toHaveTextContent("Can't tell");
  expect(screen.queryByText(/Real/)).not.toBeInTheDocument();
  expect(document.body.textContent).not.toContain("✓");
}

describe("VerifyNotice offline", () => {
  beforeEach(() => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new TypeError("offline"))),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("doesn't wait for, or ask, the network", async () => {
    saveList(DAY);
    await show(await hashFor(post));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("leaves out the role when the saved roles are more than 7 days old", async () => {
    saveHandles(new Map([[post.pubkey, "maths"]]), Date.now() - DAY);
    saveRoles(new Map([[post.pubkey, "department" as const]]), Date.now() - 9 * DAY);
    expect(await show(await hashFor(post))).toHaveTextContent(/^✓ RealSigned by @maths on/);
    expect(screen.queryByText(/Department/)).not.toBeInTheDocument();
  });
  it("shows Real, the signed text and the short code with a fresh list", async () => {
    saveList(DAY);
    expect(await show(await hashFor(post))).toHaveTextContent("Signed by @maths (Department) on");
    expect(screen.getByRole("heading")).toHaveTextContent("✓ Real");
    expect(screen.getByText(post.content)).toBeInTheDocument();
    expect(screen.getByText(/matches the paper/)).toBeInTheDocument();
    expect(screen.getByText(`${post.id.slice(0, 4)} ${post.id.slice(4, 8)}`)).toBeInTheDocument();
    expect(screen.getByText(/Checked offline/)).toBeInTheDocument();
    expect(screen.getByText(/updated yesterday/)).toBeInTheDocument();
  });

  it("can't tell with a list 8 days old, and says whose key it was", async () => {
    saveList(8 * DAY);
    expect(await show(await hashFor(post))).toHaveTextContent(/belonged to @maths.*too old/);
    expectNotReal();
    // The signed text is still shown, so the reader can compare it.
    expect(screen.getByText(post.content)).toBeInTheDocument();
  });

  it("can't tell on a phone that has never saved the list", async () => {
    expect(await show(await hashFor(post))).toHaveTextContent(/Open Chaupal once/);
    expectNotReal();
  });

  it("can't tell for a key that isn't a member", async () => {
    saveList(0, new Map([["b".repeat(64), "someone"]]));
    expect(await show(await hashFor(post))).toHaveTextContent(/isn't a Chaupal member.*npub1/);
    expectNotReal();
  });

  it("says not valid when the code was changed", async () => {
    saveList(0);
    const bytes = (await packEvent(post))!;
    bytes[bytes.length - 1] ^= 1;
    expect(await show(`#v1.${toBase64Url(bytes)}`)).toHaveTextContent("Don't trust this notice");
    expect(screen.getByRole("heading")).toHaveTextContent("✕ Not valid");
    expect(screen.queryByText(/Real/)).not.toBeInTheDocument();
  });

  it("warns that an expired notice has expired", async () => {
    saveList(0);
    const at = Math.floor(Date.now() / 1000) - 60;
    const old = signedPost("Mess closed tonight", [["expiration", String(at)]]);
    expect(await show(await hashFor(old))).toHaveTextContent(
      `This notice expired on ${formatFullTime(at)}`,
    );
    expect(screen.getByRole("heading")).toHaveTextContent("! Real, but expired");
  });

  it("is still plain Real before the expiry", async () => {
    saveList(0);
    const at = Math.floor(Date.now() / 1000) + 3600;
    await show(await hashFor(signedPost("Mess closed tonight", [["expiration", String(at)]])));
    expect(screen.getByRole("heading")).toHaveTextContent(/^✓ Real$/);
  });

  it("needs internet for a notice too long to fit", async () => {
    saveList(0);
    const long = signedPost(sampleText("hi", 1200));
    const hash = await hashFor(long);
    expect(hash.startsWith("#n1.")).toBe(true);
    expect(await show(hash)).toHaveTextContent(/too long to fit in the code/);
    expectNotReal();
  });
});

describe("VerifyNotice waits for the fresh list", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("never shows Real for a key removed since the list was saved", async () => {
    saveList(0); // the phone still has @maths
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    vi.stubGlobal("fetch", async (url: string) => {
      await answered;
      return Response.json(url.includes("nostr.json") ? { names: {} } : { members: [] });
    });
    render(<VerifyNotice hash={await hashFor(post)} relay={null} onDone={() => {}} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByText("Checking…")).toBeInTheDocument();
    expect(screen.queryByText(/Real/)).not.toBeInTheDocument();

    await act(async () => answer());
    expect(await screen.findByRole("status")).toHaveTextContent(/isn't a Chaupal member/);
    expectNotReal();
  });

  it("uses the saved list if the server doesn't answer in time", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    saveList(0);
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    render(<VerifyNotice hash={await hashFor(post)} relay={null} onDone={() => {}} />);
    expect(screen.getByText("Checking…")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(await screen.findByRole("heading")).toHaveTextContent("✓ Real");
  });
});

describe("VerifyNotice online", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(
        url.includes("nostr.json")
          ? { names: { maths: post.pubkey } }
          : { members: [{ pubkey: post.pubkey, handle: "maths", role: "department" }] },
      ),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  /** Answer the relay's last subscription with these events. */
  async function answer(relay: FakeRelay, events: Event[]) {
    await waitFor(() => expect(relay.subscriptions.length).toBeGreaterThan(0));
    const sub = relay.subscriptions[relay.subscriptions.length - 1];
    await act(async () => {
      events.forEach((event) => sub.onevent(event));
      sub.oneose();
    });
  }

  it("fetches a fresh list, so an old one doesn't matter", async () => {
    saveList(30 * DAY);
    const relay = new FakeRelay();
    await show(await hashFor(post), relay);
    await answer(relay, [post]);
    await waitFor(() => expect(screen.getByRole("heading")).toHaveTextContent("✓ Real"));
    expect(screen.queryByText(/Checked offline/)).not.toBeInTheDocument();
    expect(screen.getByText(/updated today/)).toBeInTheDocument();
  });

  it("says real but deleted when the author deleted it", async () => {
    saveList(0);
    const relay = new FakeRelay();
    const deletion = finalizeEvent(
      { kind: 5, created_at: 1765100000, tags: [["e", post.id]], content: "" },
      secretKey,
    );
    await show(await hashFor(post), relay);
    await answer(relay, [post, deletion]);
    await waitFor(() => expect(screen.getByRole("heading")).toHaveTextContent("Real, but deleted"));
    expect(screen.getByRole("status")).toHaveTextContent(/who deleted this notice on/);
    const filters = relay.subscriptions[relay.subscriptions.length - 1].filters;
    expect(filters).toContainEqual({ kinds: [5], authors: [post.pubkey], "#e": [post.id] });
  });

  it("says it's no longer on Chaupal when the relay doesn't have it", async () => {
    saveList(0);
    const relay = new FakeRelay();
    await show(await hashFor(post), relay);
    await answer(relay, []);
    await waitFor(() =>
      expect(screen.getByRole("heading")).toHaveTextContent("Real, but no longer on Chaupal"),
    );
  });

  it("says expired, not removed, when the relay no longer sends an expired notice", async () => {
    saveList(0);
    const old = signedPost("Mess closed tonight", [["expiration", "1765000100"]]);
    const relay = new FakeRelay();
    await show(await hashFor(old), relay);
    await answer(relay, []);
    expect(screen.getByRole("heading")).toHaveTextContent("Real, but expired");
    expect(screen.queryByText(/removed by moderators/)).not.toBeInTheDocument();
  });

  it("allows for expiry when the relay doesn't have a too-long notice", async () => {
    saveList(0);
    const long = signedPost(sampleText("en", 1500));
    const relay = new FakeRelay();
    await show(await hashFor(long), relay).catch(() => null);
    await answer(relay, []);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(/It may have expired, or been deleted/),
    );
  });

  it("checks a too-long notice by fetching it", async () => {
    saveList(0);
    const long = signedPost(sampleText("en", 1500));
    const relay = new FakeRelay();
    await show(await hashFor(long), relay).catch(() => null);
    await answer(relay, [long]);
    await waitFor(() => expect(screen.getByRole("heading")).toHaveTextContent("✓ Real"));
    expect(screen.getByText(long.content)).toBeInTheDocument();
  });
});
