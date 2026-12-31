import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { finalizeEvent, generateSecretKey, nip19 } from "nostr-tools";
import type { Event, Filter, Relay } from "nostr-tools";
import type { MemberRole } from "../src/lib/handles";
import { VerifyClaim } from "../src/components/VerifyClaim";
import { fetchHandles, fetchRoles } from "../src/lib/handles";

vi.mock("../src/lib/handles", () => ({ fetchHandles: vi.fn(), fetchRoles: vi.fn() }));

const DEPT_KEY = "a".repeat(64);
const MEERA_KEY = "b".repeat(64);
const DEV_KEY = "c".repeat(64);
const CLUB_KEY = "d".repeat(64);

function fakeRelay(events: Event[], options: { connected?: boolean; fail?: string } = {}): Relay {
  const { connected = true, fail } = options;
  return {
    connected,
    subscribe(
      _filters: Filter[],
      callbacks: {
        onevent?: (e: Event) => void;
        oneose?: () => void;
        onclose?: (r: string) => void;
      },
    ) {
      queueMicrotask(() => {
        if (fail) {
          callbacks.onclose?.(fail);
          return;
        }
        for (const event of events) {
          callbacks.onevent?.(event);
        }
        callbacks.oneose?.();
      });
      return { close() {} };
    },
  } as unknown as Relay;
}

describe("VerifyClaim", () => {
  const handles = new Map([
    [DEPT_KEY, "maths-dept"],
    [MEERA_KEY, "meera"],
    [DEV_KEY, "dev"],
    [CLUB_KEY, "quizclub"],
  ]);
  const roles = new Map<string, MemberRole>([
    [DEPT_KEY, "department"],
    [MEERA_KEY, "student"],
    [DEV_KEY, "student"],
    [CLUB_KEY, "club"],
  ]);

  beforeEach(() => {
    vi.mocked(fetchHandles).mockResolvedValue(handles);
    vi.mocked(fetchRoles).mockResolvedValue(roles);
  });

  const deptDenial: Event = {
    id: "1".repeat(64),
    pubkey: DEPT_KEY,
    created_at: 1765000000,
    kind: 1,
    tags: [],
    content:
      "The mid-sem schedule is unchanged. Please ignore the screenshot going around that says it was postponed: it did not come from this office.",
    sig: "0".repeat(128),
  };

  it("finds a long notice whose text is pasted", async () => {
    const user = userEvent.setup();
    const notice: Event = {
      ...deptDenial,
      id: "7".repeat(64),
      kind: 30023,
      tags: [
        ["d", "library-hours"],
        ["title", "Library hours"],
      ],
      content: "The central library stays open all night during the mid-semester exams.",
    };
    const relay = {
      connected: true,
      // Like a relay, only send what a filter's kinds ask for.
      subscribe(filters: Filter[], callbacks: Parameters<Relay["subscribe"]>[1]) {
        queueMicrotask(() => {
          if (filters.some((f) => f.kinds?.includes(notice.kind))) callbacks.onevent?.(notice);
          callbacks.oneose?.();
        });
        return { close() {} };
      },
    } as unknown as Relay;
    render(<VerifyClaim relay={relay} handles={handles} roles={roles} connected={true} />);

    await user.type(screen.getByRole("textbox"), notice.content);
    await user.click(screen.getByRole("button", { name: "Check" }));

    expect(await screen.findByText(/Exact text match/)).toHaveTextContent("@maths-dept");
  });

  it("shows handle and role for a department exact match without saying official", async () => {
    const user = userEvent.setup();
    render(
      <VerifyClaim
        relay={fakeRelay([deptDenial])}
        handles={handles}
        roles={roles}
        connected={true}
      />,
    );

    await user.type(screen.getByLabelText("Forwarded message to check"), deptDenial.content);
    await user.click(screen.getByRole("button", { name: "Check" }));

    expect(
      await screen.findByText(
        "Exact text match — signed by @maths-dept (department) on 6 Dec 2025",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Signed by @maths-dept (department) on 6 Dec 2025"),
    ).toBeInTheDocument();
  });

  it("shows all exact signers and still surfaces related department denial", async () => {
    const user = userEvent.setup();
    const fakeText = "Maths mid-sem postponed to Monday. Official.";
    const meeraPost: Event = {
      ...deptDenial,
      id: "2".repeat(64),
      pubkey: MEERA_KEY,
      content: fakeText,
    };
    const devPost: Event = {
      ...deptDenial,
      id: "3".repeat(64),
      pubkey: DEV_KEY,
      content: fakeText,
    };

    render(
      <VerifyClaim
        relay={fakeRelay([meeraPost, devPost, deptDenial])}
        handles={handles}
        roles={roles}
        connected={true}
      />,
    );

    await user.type(screen.getByLabelText("Forwarded message to check"), `Fwd: ${fakeText}`);
    await user.click(screen.getByRole("button", { name: "Check" }));

    expect(
      await screen.findByText(
        "Exact text matches (2) — signed by @meera (student) on 6 Dec 2025, @dev (student) on 6 Dec 2025",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/posts from students, clubs, or bhawans are not department notices/i),
    ).toBeInTheDocument();
    expect(screen.getByText("Related signed posts on Chaupal")).toBeInTheDocument();
    expect(screen.getByText(deptDenial.content)).toBeInTheDocument();
  });

  it("notes that a club post is not a department notice", async () => {
    const user = userEvent.setup();
    const clubPost: Event = {
      ...deptDenial,
      id: "4".repeat(64),
      pubkey: CLUB_KEY,
      content: "Quiz postponed to Monday due to mid-sems.",
    };

    render(
      <VerifyClaim
        relay={fakeRelay([clubPost])}
        handles={handles}
        roles={roles}
        connected={true}
      />,
    );

    await user.type(screen.getByLabelText("Forwarded message to check"), clubPost.content);
    await user.click(screen.getByRole("button", { name: "Check" }));

    expect(
      await screen.findByText("Exact text match — signed by @quizclub (club) on 6 Dec 2025"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/posts from students, clubs, or bhawans are not department notices/i),
    ).toBeInTheDocument();
  });

  it("warns clearly when only a near match is found", async () => {
    const user = userEvent.setup();
    render(
      <VerifyClaim
        relay={fakeRelay([deptDenial])}
        handles={handles}
        roles={roles}
        connected={true}
      />,
    );

    await user.type(
      screen.getByLabelText("Forwarded message to check"),
      "Maths mid-sem postponed to Monday. Official.",
    );
    await user.click(screen.getByRole("button", { name: "Check" }));

    expect(
      await screen.findByText("No exact match — similar signed posts found"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Exact text match/)).not.toBeInTheDocument();
  });

  it("shows nothing found for made-up text", async () => {
    const user = userEvent.setup();
    render(<VerifyClaim relay={fakeRelay([])} handles={handles} roles={roles} connected={true} />);

    await user.type(
      screen.getByLabelText("Forwarded message to check"),
      "All classes cancelled tomorrow.",
    );
    await user.click(screen.getByRole("button", { name: "Check" }));

    expect(await screen.findByText("No signed post found")).toBeInTheDocument();
  });

  it("prompts for words on punctuation-only text instead of saying nothing found", async () => {
    const user = userEvent.setup();
    render(<VerifyClaim relay={fakeRelay([])} handles={handles} roles={roles} connected={true} />);

    await user.type(screen.getByLabelText("Forwarded message to check"), "???");
    await user.click(screen.getByRole("button", { name: "Check" }));

    expect(await screen.findByText("Enter words from the message to check")).toBeInTheDocument();
    expect(screen.queryByText("No signed post found")).not.toBeInTheDocument();
  });

  it("shows couldn't check error separately when search fails or relay is offline", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <VerifyClaim
        relay={fakeRelay([], { fail: "relay closed subscription" })}
        handles={handles}
        roles={roles}
        connected={true}
      />,
    );

    await user.type(screen.getByLabelText("Forwarded message to check"), "Mid-sem postponed");
    await user.click(screen.getByRole("button", { name: "Check" }));

    expect(await screen.findByText("Couldn't check right now")).toBeInTheDocument();
    expect(screen.getByText("relay closed subscription")).toBeInTheDocument();
    expect(screen.queryByText("No signed post found")).not.toBeInTheDocument();

    rerender(
      <VerifyClaim
        relay={fakeRelay([], { connected: false })}
        handles={handles}
        roles={roles}
        connected={false}
      />,
    );
    expect(screen.getByText(/Offline — couldn't check right now/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check" })).toBeDisabled();
  });

  it.each([
    ["a student", MEERA_KEY, "verify-result--near"],
    ["a department", DEPT_KEY, "verify-result--exact"],
  ])("colours an exact copy signed by %s accordingly", async (_who, pubkey, className) => {
    const user = userEvent.setup();
    const post = { ...deptDenial, pubkey };
    render(
      <VerifyClaim relay={fakeRelay([post])} handles={handles} roles={roles} connected={true} />,
    );

    await user.type(screen.getByLabelText("Forwarded message to check"), post.content);
    await user.click(screen.getByRole("button", { name: "Check" }));

    const heading = await screen.findByText(/^Exact text match/);
    expect(heading.closest(".verify-result")).toHaveClass(className);
  });

  // Like a relay that has these events, whatever the filters ask for.
  async function check(events: Event[], pasted: string) {
    const user = userEvent.setup();
    render(
      <VerifyClaim relay={fakeRelay(events)} handles={handles} roles={roles} connected={true} />,
    );
    await user.type(screen.getByRole("textbox"), pasted);
    await user.click(screen.getByRole("button", { name: "Check" }));
  }

  it("matches a mention as the page shows it", async () => {
    const npub = nip19.npubEncode(MEERA_KEY);
    await check(
      [{ ...deptDenial, content: `Well done nostr:${npub} on the quiz` }],
      "Well done @meera on the quiz",
    );

    expect(await screen.findByText(/^Exact text match/)).toBeInTheDocument();
  });

  it("matches a long notice copied from the formatted page", async () => {
    const notice: Event = {
      ...deptDenial,
      kind: 30023,
      tags: [["d", "mess"]],
      content: "## Dinner\n\nThe mess serves **dinner** until [9 pm](https://example.org).",
    };
    await check([notice], "Dinner The mess serves dinner until 9 pm.");

    expect(await screen.findByText(/^Exact text match/)).toBeInTheDocument();
  });

  it("never confirms a notice its author deleted", async () => {
    const deletion: Event = {
      ...finalizeEvent(
        { kind: 5, created_at: 1765100000, tags: [["e", "9".repeat(64)]], content: "" },
        generateSecretKey(),
      ),
    };
    const author = generateSecretKey();
    const notice = finalizeEvent(
      { kind: 1, created_at: 1765000000, tags: [], content: "Quiz moved to Sunday" },
      author,
    );
    const real = finalizeEvent(
      { kind: 5, created_at: 1765100000, tags: [["e", notice.id]], content: "" },
      author,
    );
    const relay = {
      connected: true,
      subscribe(filters: Filter[], callbacks: Parameters<Relay["subscribe"]>[1]) {
        queueMicrotask(() => {
          const found = "search" in filters[0] ? [notice] : [notice, real, deletion];
          for (const event of found) callbacks.onevent?.(event);
          callbacks.oneose?.();
        });
        return { close() {} };
      },
    } as unknown as Relay;
    const user = userEvent.setup();
    render(<VerifyClaim relay={relay} handles={handles} roles={roles} connected={true} />);
    await user.type(screen.getByRole("textbox"), notice.content);
    await user.click(screen.getByRole("button", { name: "Check" }));

    expect(await screen.findByText("Deleted by its author")).toBeInTheDocument();
    expect(screen.queryByText(/^Exact text match/)).not.toBeInTheDocument();
  });

  it("uses the roles as they are now, not as the page loaded them", async () => {
    vi.mocked(fetchRoles).mockResolvedValue(new Map());
    await check([deptDenial], deptDenial.content);

    expect(await screen.findByText(/not department notices/)).toBeInTheDocument();
  });

  it("says so when the list of roles can't be loaded", async () => {
    vi.mocked(fetchRoles).mockRejectedValue(new Error("offline"));
    await check([deptDenial], deptDenial.content);

    expect(await screen.findByText(/Couldn't load the list of members/)).toBeInTheDocument();
    expect(screen.queryByText(/^Exact text match/)).not.toBeInTheDocument();
  });
});
