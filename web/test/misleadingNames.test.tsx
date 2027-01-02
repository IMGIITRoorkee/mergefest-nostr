import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook, screen } from "@testing-library/react";
import type { Event, Relay } from "nostr-tools";
import { Feed } from "../src/components/Feed";
import { fetchRoles } from "../src/lib/handles";
import {
  setMisleadingNames,
  useShownProfiles,
  withoutMisleadingNames,
} from "../src/lib/misleadingNames";
import type { Profile } from "../src/lib/posts";
import { FakeRelay } from "./fakeRelay";

const NOW = 1765000000;
const DEV = "d".repeat(64);
const MATHS = "a".repeat(64);
const IMPOSTOR = "Department of Mathematics";

const handles = new Map([
  [DEV, "dev"],
  [MATHS, "maths-dept"],
]);

function event(pubkey: string, kind: number, content: string, createdAt = NOW): Event {
  return {
    id: `${pubkey.slice(0, 4)}-${kind}-${content}`,
    pubkey,
    created_at: createdAt,
    kind,
    tags: [],
    content,
    sig: "",
  };
}

const members = (hidden: string[]) => ({
  members: [
    {
      pubkey: DEV,
      handle: "dev",
      role: "student",
      ...(hidden.includes(DEV) && { name_hidden: true }),
    },
    { pubkey: MATHS, handle: "maths-dept", role: "department" },
  ],
});

/** Show a post from dev and one from the department, each with a saved profile. */
function showFeed() {
  const relay = new FakeRelay();
  relay.connected = true;
  render(<Feed relay={relay as unknown as Relay} handles={handles} />);
  const posts = [...relay.subscriptions]
    .reverse()
    .find((s) => !s.closed && s.filters.some((f) => f.kinds?.includes(1)))!;
  act(() => {
    posts.onevent(event(DEV, 1, "Exam is cancelled, stay home"));
    posts.onevent(event(MATHS, 1, "Exam is on Monday", NOW - 1));
    posts.oneose();
  });
  const lookup = relay.subscriptions.find(
    (s) => s.filters[0].kinds?.includes(0) && s.filters[0].authors,
  )!;
  act(() => {
    lookup.onevent(event(DEV, 0, JSON.stringify({ name: IMPOSTOR, about: "hi" }), NOW - 100));
    lookup.onevent(event(MATHS, 0, JSON.stringify({ name: IMPOSTOR }), NOW - 100));
    lookup.oneose();
  });
}

/** The name in bold and the handle beside it, for each post on the page. */
const headers = () =>
  [...document.querySelectorAll(".post-header")].map((header) => [
    header.querySelector(".post-name")!.textContent,
    header.querySelector(".post-handle")!.textContent,
  ]);

beforeEach(() => {
  vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 500 } }));
});

afterEach(() => {
  act(() => setMisleadingNames([]));
  vi.unstubAllGlobals();
});

describe("A profile name that passes for an official account", () => {
  it("is replaced by the handle in the feed, and the official account keeps its name", () => {
    act(() => setMisleadingNames([DEV]));
    showFeed();
    expect(headers()).toEqual([
      ["dev", "@dev✓"],
      [IMPOSTOR, "@maths-dept✓"],
    ]);
    expect(screen.getAllByText(IMPOSTOR)).toHaveLength(1);
  });

  it("is shown as saved when the relay doesn't list it", () => {
    showFeed();
    expect(headers()[0]).toEqual([IMPOSTOR, "@dev✓"]);
  });

  it("is hidden as soon as the member list says so, and shown again once it is fixed", async () => {
    showFeed();
    vi.stubGlobal("fetch", async () => Response.json(members([DEV])));
    await act(async () => void (await fetchRoles()));
    expect(headers()[0]).toEqual(["dev", "@dev✓"]);

    vi.stubGlobal("fetch", async () => Response.json(members([])));
    await act(async () => void (await fetchRoles()));
    expect(headers()[0]).toEqual([IMPOSTOR, "@dev✓"]);
  });

  it("keeps the rest of the profile", () => {
    const profiles: Record<string, Profile> = {
      [DEV]: { name: IMPOSTOR, about: "hi", picture: "https://example.org/a.png", createdAt: 5 },
      [MATHS]: { name: IMPOSTOR, createdAt: 6 },
    };
    expect(withoutMisleadingNames(profiles, new Set([DEV]))).toEqual({
      [DEV]: { name: undefined, about: "hi", picture: "https://example.org/a.png", createdAt: 5 },
      [MATHS]: { name: IMPOSTOR, createdAt: 6 },
    });
  });

  it("returns the same profiles when nothing has to be hidden", () => {
    const profiles: Record<string, Profile> = { [MATHS]: { name: IMPOSTOR, createdAt: 6 } };
    expect(withoutMisleadingNames(profiles, new Set([DEV]))).toBe(profiles);
    const { result, rerender } = renderHook(() => useShownProfiles(profiles));
    const first = result.current;
    act(() => setMisleadingNames([DEV]));
    rerender();
    expect(result.current).toBe(first);
  });

  it("ignores a name_hidden that isn't true", async () => {
    showFeed();
    vi.stubGlobal("fetch", async () =>
      Response.json({
        members: [{ pubkey: DEV, handle: "dev", role: "student", name_hidden: "no" }],
      }),
    );
    await act(async () => void (await fetchRoles()));
    expect(headers()[0]).toEqual([IMPOSTOR, "@dev✓"]);
  });
});
