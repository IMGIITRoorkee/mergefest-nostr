import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Event, Filter, Relay } from "nostr-tools";
import type { MemberRole } from "../src/lib/handles";
import { VerifyClaim } from "../src/components/VerifyClaim";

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
      await screen.findByText("Exact text match — signed by @maths-dept (department)"),
    ).toBeInTheDocument();
    expect(screen.getByText("department")).toBeInTheDocument();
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
        "Exact text matches (2) — signed by @meera (student), @dev (student)",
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
      await screen.findByText("Exact text match — signed by @quizclub (club)"),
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
});
