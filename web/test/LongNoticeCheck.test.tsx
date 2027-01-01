import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { finalizeEvent, generateSecretKey, type Event } from "nostr-tools";
import { PrintNotice } from "../src/components/PrintNotice";
import { VerifyNotice } from "../src/components/VerifyNotice";
import { noticeLink, readHash, shortCode } from "../src/lib/noticeCode";
import { saveHandles, saveRoles } from "../src/lib/savedMembers";
import { FakeRelay } from "./fakeRelay";
import { sampleText, secretKey } from "./noticeText";

const ORIGIN = "https://chaupal.example";

function notice(content: string, created_at = 1765000000, key = secretKey): Event {
  const tags = [
    ["d", "mess-timings"],
    ["title", "Mess timings"],
  ];
  return finalizeEvent({ kind: 30023, created_at, tags, content }, key);
}

const short = notice("## Dinner\n\nStarts at **8 pm**.");
const long = notice(sampleText("en", 2000));
const edited = notice("Dinner has moved to 9 pm.", 1765100000);

async function hashFor(event: Event) {
  return new URL((await noticeLink(event, ORIGIN)).url).hash;
}

async function show(hash: string, relay: FakeRelay | null = null) {
  render(<VerifyNotice hash={hash} relay={relay} onDone={() => {}} />);
  return screen.findByRole("status");
}

/** With a relay, a long code shows "Checking…" until the relay answers. */
function open(hash: string, relay: FakeRelay) {
  render(<VerifyNotice hash={hash} relay={relay} onDone={() => {}} />);
}

/** Answer the relay's last subscription with these events. */
async function answer(relay: FakeRelay, events: Event[], count = 1) {
  await waitFor(() => expect(relay.subscriptions.length).toBeGreaterThanOrEqual(count));
  const sub = relay.subscriptions[relay.subscriptions.length - 1];
  await act(async () => {
    events.forEach((event) => sub.onevent(event));
    sub.oneose();
  });
}

// The notice's own Markdown has headings too, so look inside the verdict.
const heading = () => within(screen.getByRole("status")).getByRole("heading");

beforeEach(() => {
  saveHandles(new Map([[short.pubkey, "mess"]]), Date.now());
  saveRoles(new Map([[short.pubkey, "bhawan" as const]]), Date.now());
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(
      url.includes("nostr.json")
        ? { names: { mess: short.pubkey } }
        : { members: [{ pubkey: short.pubkey, handle: "mess", role: "bhawan" }] },
    ),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a long notice's code", () => {
  it("holds a short notice whole", async () => {
    expect((await hashFor(short)).startsWith("#v1.")).toBe(true);
  });

  it("points to a long one by id, author and d tag", async () => {
    const code = await readHash(await hashFor(long));

    expect(code).toEqual({
      type: "address",
      printed: { id: long.id, pubkey: long.pubkey, identifier: "mess-timings" },
    });
  });

  it("is rejected if the author didn't sign that id", async () => {
    const forged = { ...long, pubkey: notice("x", 1, generateSecretKey()).pubkey };

    expect(await show(await hashFor(forged))).toHaveTextContent("Not valid");
  });
});

describe("checking a long notice", () => {
  it("shows the title and formatting from a full code with no network", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);

    await show(await hashFor(short));

    expect(heading()).toHaveTextContent("✓ Real");
    // The first test to need the Markdown chunk waits for it to load, which takes longer on a busy machine.
    expect(await screen.findByText("8 pm", {}, { timeout: 5000 })).toContainHTML("8 pm");
    expect(screen.getByRole("heading", { name: "Mess timings" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Dinner" })).toBeInTheDocument();
  });

  it("says edited since when a full code has a newer version on the relay", async () => {
    const relay = new FakeRelay();
    await show(await hashFor(short), relay);

    await answer(relay, [edited]);

    await waitFor(() => expect(heading()).toHaveTextContent("! Real, but edited since"));
    // The text is still the printed one, to compare with the paper.
    expect(await screen.findByText("8 pm")).toBeInTheDocument();
  });

  it("shows the current version, and says so, for an edited notice too long to fit", async () => {
    const relay = new FakeRelay();
    open(await hashFor(long), relay);

    await answer(relay, [edited]);

    await waitFor(() => expect(heading()).toHaveTextContent("! Real, but edited since"));
    expect(await screen.findByText("Dinner has moved to 9 pm.")).toBeInTheDocument();
    expect(screen.getByText(/The paper shows an earlier one/)).toBeInTheDocument();
    expect(screen.getByText(shortCode(long.id))).toBeInTheDocument();
  });

  it("is Real when the relay still has the printed version", async () => {
    const relay = new FakeRelay();
    open(await hashFor(long), relay);

    await answer(relay, [long]);
    await answer(relay, [long], 2);

    await waitFor(() => expect(heading()).toHaveTextContent("✓ Real"));
  });

  it("says deleted when the author deleted it by address", async () => {
    const relay = new FakeRelay();
    const deletion = finalizeEvent(
      {
        kind: 5,
        created_at: 1765200000,
        tags: [["a", `30023:${short.pubkey}:mess-timings`]],
        content: "",
      },
      secretKey,
    );
    await show(await hashFor(short), relay);

    await answer(relay, [deletion]);

    await waitFor(() => expect(heading()).toHaveTextContent("! Real, but deleted"));
  });

  it("can't tell when a long one was hidden or deleted and nothing comes back", async () => {
    const relay = new FakeRelay();
    open(await hashFor(long), relay);

    await answer(relay, []);

    await waitFor(() => expect(screen.getByText(/isn't on Chaupal/)).toBeInTheDocument());
    expect(heading()).toHaveTextContent("Can't tell");
  });
});

describe("printing a long notice", () => {
  it("prints the title and the formatting, not the Markdown", async () => {
    render(<PrintNotice event={short} handle="mess" onClose={() => {}} />);

    expect(await screen.findByRole("heading", { name: "Dinner" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Mess timings" })).toBeInTheDocument();
    expect(screen.queryByText(/\*\*8 pm\*\*/)).not.toBeInTheDocument();
  });
});
