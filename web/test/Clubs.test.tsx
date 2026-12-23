import { describe, expect, it } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { generateSecretKey, getPublicKey, type Relay } from "nostr-tools";
import { Clubs } from "../src/components/Clubs";
import {
  APPROVAL_KIND,
  buildCommunityEvent,
  buildCommunityPostEvent,
  COMMUNITY_KIND,
  COMMUNITY_POST_KIND,
} from "../src/lib/communities";
import { FakeRelay } from "./fakeRelay";

describe("Clubs component", () => {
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
    const relay = new FakeRelay();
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
    await user.type(screen.getByLabelText("Post to Robotics Club"), "New rover prototype!");
    await user.click(screen.getByRole("button", { name: "Post to club" }));

    expect(relay.published).toHaveLength(1);
    expect(relay.published[0].kind).toBe(COMMUNITY_POST_KIND);
    expect(screen.getByText("New rover prototype!")).toBeInTheDocument();
    expect(screen.getAllByText("Waiting for a moderator").length).toBeGreaterThan(0);
    expect(screen.getByText("No approved posts yet.")).toBeInTheDocument();

    const submittedPost = relay.published[0];
    unmount();

    const modRelay = new FakeRelay();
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

  it("lets the club owner remove a moderator via an updated 34550", async () => {
    const user = userEvent.setup();
    const relay = new FakeRelay();
    const clubEvent = buildCommunityEvent(
      clubKey,
      { d: "robotics", name: "Robotics Club", description: "", moderators: [clubPub, modPub] },
      1000,
    );
    const post = buildCommunityPostEvent(
      studentKey,
      {
        address: `34550:${clubPub}:robotics`,
        pubkey: clubPub,
        d: "robotics",
        name: "Robotics Club",
        description: "",
        moderators: [clubPub, modPub],
        event: clubEvent,
      },
      "Hello",
      1001,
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

    act(() => {
      relay.subscriptions[0].onevent(clubEvent);
      relay.subscriptions[0].oneose();
    });

    await user.click(screen.getByRole("button", { name: "Open page" }));
    act(() => {
      relay.subscriptions[1].onevent(post);
      relay.subscriptions[1].oneose();
    });

    const removeButtons = screen.getAllByRole("button", { name: "Remove" });
    await user.click(removeButtons[1]);

    expect(relay.published).toHaveLength(1);
    expect(relay.published[0].kind).toBe(COMMUNITY_KIND);
    const remainingMods = relay.published[0].tags
      .filter((t) => t[0] === "p" && t[3] === "moderator")
      .map((t) => t[1]);
    expect(remainingMods).toEqual([clubPub]);
  });
});
