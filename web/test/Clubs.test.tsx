import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { generateSecretKey, getPublicKey, type Relay } from "nostr-tools";
import { Clubs } from "../src/components/Clubs";
import {
  APPROVAL_KIND,
  buildApprovalEvent,
  buildCommunityEvent,
  buildCommunityPostEvent,
  COMMUNITY_KIND,
  COMMUNITY_POST_KIND,
  parseCommunity,
} from "../src/lib/communities";
import { FakeRelay } from "./fakeRelay";

function connectedRelay() {
  const relay = new FakeRelay();
  relay.connected = true;
  return relay;
}

describe("Clubs component", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const clubKey = generateSecretKey();
  const clubPub = getPublicKey(clubKey);
  const modKey = generateSecretKey();
  const modPub = getPublicKey(modKey);
  const studentKey = generateSecretKey();
  const studentPub = getPublicKey(studentKey);

  const handles = new Map([
    [clubPub, "robotics"],
    [modPub, "mod1"],
    [studentPub, "student1"],
  ]);

  it("lets a student post, shows waiting state, and lets a moderator approve", async () => {
    const user = userEvent.setup();
    const relay = connectedRelay();
    const clubEvent = buildCommunityEvent(
      clubKey,
      { d: "robotics", name: "Robotics Club", description: "Campus bots", moderators: [modPub] },
      1000,
    );

    const { unmount } = render(
      <Clubs
        relay={relay as unknown as Relay}
        handles={handles}
        secretKey={studentKey}
        pubkey={studentPub}
        connected
      />,
    );

    act(() => {
      relay.subscriptions[0].onevent(clubEvent);
      relay.subscriptions[0].oneose();
    });

    await user.click(screen.getByRole("button", { name: "Open page" }));
    act(() => {
      relay.subscriptions[1].oneose();
    });
    await user.type(screen.getByLabelText("Post to Robotics Club"), "New rover prototype!");
    await user.click(screen.getByRole("button", { name: "Post to club" }));

    expect(relay.published).toHaveLength(1);
    expect(relay.published[0].kind).toBe(COMMUNITY_POST_KIND);
    expect(screen.getByText("New rover prototype!")).toBeInTheDocument();
    expect(screen.getAllByText("Waiting for a moderator").length).toBeGreaterThan(0);
    expect(screen.getByText("No approved posts yet.")).toBeInTheDocument();

    const submittedPost = relay.published[0];
    unmount();

    const modRelay = connectedRelay();
    render(
      <Clubs
        relay={modRelay as unknown as Relay}
        handles={handles}
        secretKey={modKey}
        pubkey={modPub}
        connected
      />,
    );

    act(() => {
      modRelay.subscriptions[0].onevent(clubEvent);
      modRelay.subscriptions[0].oneose();
    });
    await user.click(screen.getByRole("button", { name: "Open page" }));

    act(() => {
      modRelay.subscriptions[1].onevent(submittedPost);
      modRelay.subscriptions[1].oneose();
    });

    expect(screen.getByText("Pending approval (1)")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Approve" }));

    expect(modRelay.published).toHaveLength(1);
    expect(modRelay.published[0].kind).toBe(APPROVAL_KIND);
    expect(screen.queryByText("Pending approval (1)")).not.toBeInTheDocument();
    expect(screen.getByText("New rover prototype!")).toBeInTheDocument();
  });

  it("moves an approved post back to pending when its moderator is removed", async () => {
    const user = userEvent.setup();
    const relay = connectedRelay();
    const clubEvent = buildCommunityEvent(
      clubKey,
      { d: "robotics", name: "Robotics Club", description: "", moderators: [clubPub, modPub] },
      1000,
    );
    const community = parseCommunity(clubEvent)!;
    const post = buildCommunityPostEvent(studentKey, community, "Approved by mod1", 1001);
    const approval = buildApprovalEvent(modKey, community, post, 1002);

    render(
      <Clubs
        relay={relay as unknown as Relay}
        handles={handles}
        secretKey={clubKey}
        pubkey={clubPub}
        connected
        canCreateCommunity
      />,
    );

    act(() => {
      relay.subscriptions[0].onevent(clubEvent);
      relay.subscriptions[0].oneose();
    });

    await user.click(screen.getByRole("button", { name: "Open page" }));
    act(() => {
      relay.subscriptions[1].onevent(post);
      relay.subscriptions[1].onevent(approval);
      relay.subscriptions[1].oneose();
    });

    expect(screen.queryByText("Pending approval (1)")).not.toBeInTheDocument();
    expect(screen.getByText("Approved by mod1")).toBeInTheDocument();

    const removeButtons = screen.getAllByRole("button", { name: "Remove" });
    await user.click(removeButtons[1]);

    expect(relay.published).toHaveLength(1);
    expect(relay.published[0].kind).toBe(COMMUNITY_KIND);
    const remainingMods = relay.published[0].tags
      .filter((t) => t[0] === "p" && t[3] === "moderator")
      .map((t) => t[1]);
    expect(remainingMods).toEqual([clubPub]);
    expect(screen.getByText("Pending approval (1)")).toBeInTheDocument();
    expect(screen.getByText("No approved posts yet.")).toBeInTheDocument();
  });

  it("reloads the club page when the relay sends a new VISIBILITY version", async () => {
    const user = userEvent.setup();
    const relay = connectedRelay();
    const clubEvent = buildCommunityEvent(
      clubKey,
      { d: "robotics", name: "Robotics Club", description: "", moderators: [modPub] },
      1000,
    );
    const community = parseCommunity(clubEvent)!;
    const post = buildCommunityPostEvent(studentKey, community, "Soon to be hidden", 1001);
    const approval = buildApprovalEvent(modKey, community, post, 1002);

    render(
      <Clubs
        relay={relay as unknown as Relay}
        handles={handles}
        secretKey={studentKey}
        pubkey={studentPub}
        connected
      />,
    );

    act(() => {
      relay.subscriptions[0].onevent(clubEvent);
      relay.subscriptions[0].oneose();
    });

    await user.click(screen.getByRole("button", { name: "Open page" }));
    const clubSub = relay.subscriptions[1] as unknown as {
      onevent: (e: unknown) => void;
      oneose: () => void;
      oncustom?: (msg: [string, string, string]) => void;
    };

    act(() => {
      clubSub.oncustom?.(["VISIBILITY", "chaupal-feed:1", "v1"]);
      clubSub.onevent(post);
      clubSub.onevent(approval);
      clubSub.oneose();
    });
    expect(screen.getByText("Soon to be hidden")).toBeInTheDocument();

    const subsBefore = relay.subscriptions.length;
    act(() => {
      clubSub.oncustom?.(["VISIBILITY", "chaupal-feed:1", "v2"]);
    });

    expect(relay.subscriptions.length).toBeGreaterThan(subsBefore);
    expect(screen.queryByText("Soon to be hidden")).not.toBeInTheDocument();
    expect(screen.getByText("Loading posts...")).toBeInTheDocument();

    act(() => {
      relay.subscriptions[relay.subscriptions.length - 1].oneose();
    });
    expect(screen.getByText("No approved posts yet.")).toBeInTheDocument();
  });

  it("refuses creating a club page with a slug that already exists", async () => {
    const user = userEvent.setup();
    const relay = connectedRelay();
    const clubEvent = buildCommunityEvent(
      clubKey,
      { d: "robotics", name: "Robotics Club", description: "", moderators: [clubPub, modPub] },
      1000,
    );

    render(
      <Clubs
        relay={relay as unknown as Relay}
        handles={handles}
        secretKey={clubKey}
        pubkey={clubPub}
        connected
        canCreateCommunity
      />,
    );

    expect(screen.getByRole("button", { name: "Create club page" })).toBeDisabled();

    act(() => {
      relay.subscriptions[0].onevent(clubEvent);
      relay.subscriptions[0].oneose();
    });

    expect(screen.getByRole("button", { name: "Create club page" })).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Create club page" }));
    await user.type(screen.getByLabelText("Page ID (slug)"), "robotics");
    await user.type(screen.getByLabelText("Club name"), "Duplicate Robotics");
    await user.click(screen.getByRole("button", { name: "Create page" }));

    expect(relay.published).toHaveLength(0);
    expect(screen.getByText("You already have a club page with that ID.")).toBeInTheDocument();
  });

  it("shows a loading line until EOSE and retries after a timeout", async () => {
    vi.useFakeTimers();
    const relay = connectedRelay();
    const clubEvent = buildCommunityEvent(
      clubKey,
      { d: "robotics", name: "Robotics Club", description: "", moderators: [modPub] },
      1000,
    );
    const community = parseCommunity(clubEvent)!;
    const post = buildCommunityPostEvent(studentKey, community, "Arrived after retry", 1001);
    const approval = buildApprovalEvent(modKey, community, post, 1002);

    render(
      <Clubs
        relay={relay as unknown as Relay}
        handles={handles}
        secretKey={studentKey}
        pubkey={studentPub}
        connected
      />,
    );

    act(() => {
      relay.subscriptions[0].onevent(clubEvent);
      relay.subscriptions[0].oneose();
    });

    act(() => {
      screen.getByRole("button", { name: "Open page" }).click();
    });

    expect(screen.getByText("Loading posts...")).toBeInTheDocument();
    expect(screen.queryByText("No approved posts yet.")).not.toBeInTheDocument();

    const subsBeforeTimeout = relay.subscriptions.length;
    act(() => {
      vi.advanceTimersToNextTimer();
    });

    expect(relay.subscriptions.length).toBeGreaterThan(subsBeforeTimeout);
    expect(screen.getByText("Loading posts...")).toBeInTheDocument();

    const retrySub = relay.subscriptions[relay.subscriptions.length - 1];
    act(() => {
      retrySub.onevent(post);
      retrySub.onevent(approval);
      retrySub.oneose();
    });

    expect(screen.queryByText("Loading posts...")).not.toBeInTheDocument();
    expect(screen.getByText("Arrived after retry")).toBeInTheDocument();
  });
});
