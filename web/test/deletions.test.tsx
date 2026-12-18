import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { finalizeEvent, getPublicKey, verifyEvent, type Event, type Relay } from "nostr-tools";
import { Feed } from "../src/components/Feed";
import { removeDeleted, signDeletion } from "../src/lib/deletions";
import { newSecretKey } from "../src/lib/keys";
import { replyTags } from "../src/lib/threads";
import { FakeRelay } from "./fakeRelay";

const meera = newSecretKey();
const rahul = newSecretKey();

function post(content: string, key = meera): Event {
  return finalizeEvent({ kind: 1, created_at: 1, tags: [], content }, key);
}

afterEach(() => vi.restoreAllMocks());

describe("signDeletion", () => {
  it("names the post and its kind, signed by the author", () => {
    const quiz = post("quiz");
    const deletion = signDeletion(quiz, meera);
    expect(deletion.kind).toBe(5);
    expect(deletion.pubkey).toBe(quiz.pubkey);
    expect(deletion.tags).toEqual([
      ["e", quiz.id],
      ["k", "1"],
    ]);
    expect(verifyEvent(JSON.parse(JSON.stringify(deletion)))).toBe(true);
  });
});

describe("removeDeleted", () => {
  it("removes the author's own post", () => {
    const quiz = post("quiz");
    const movie = post("movie");
    expect(removeDeleted([quiz, movie], signDeletion(quiz, meera))).toEqual([movie]);
  });

  it("ignores a deletion of someone else's post", () => {
    const items = [post("quiz")];
    const forged = finalizeEvent(
      { kind: 5, created_at: 2, tags: [["e", items[0].id]], content: "" },
      rahul,
    );
    expect(removeDeleted(items, forged)).toBe(items);
  });
});

describe("Feed", () => {
  function renderFeed(key: Uint8Array) {
    const relay = new FakeRelay();
    relay.connected = true;
    render(
      <Feed
        relay={relay as unknown as Relay}
        handles={new Map()}
        secretKey={key}
        currentPubkey={getPublicKey(key)}
      />,
    );
    const [subscription] = relay.subscriptions;
    const deliver = (...events: Event[]) =>
      act(() => events.forEach((event) => subscription.onevent(event)));
    act(() => subscription.oneose());
    return { relay, deliver };
  }

  it("shows Delete only on your own posts, and publishes a deletion", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { relay, deliver } = renderFeed(meera);
    const mine = post("mine");
    deliver(mine, post("theirs", rahul));

    const buttons = screen.getAllByRole("button", { name: "Delete" });
    expect(buttons).toHaveLength(1);
    await act(async () => fireEvent.click(buttons[0]));
    expect(window.confirm).toHaveBeenCalledWith("Delete this post?");
    expect(relay.published).toHaveLength(1);
    expect(relay.published[0].kind).toBe(5);
    expect(relay.published[0].tags[0]).toEqual(["e", mine.id]);
  });

  it("publishes nothing if you cancel", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const { relay, deliver } = renderFeed(meera);
    deliver(post("mine"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Delete" })));
    expect(relay.published).toHaveLength(0);
  });

  it("removes a post when its deletion arrives, but not for a forged one", () => {
    const { deliver } = renderFeed(rahul);
    const quiz = post("quiz");
    deliver(quiz);
    deliver(finalizeEvent({ kind: 5, created_at: 2, tags: [["e", quiz.id]], content: "" }, rahul));
    expect(screen.getByText("quiz")).toBeInTheDocument();
    deliver(signDeletion(quiz, meera));
    expect(screen.queryByText("quiz")).not.toBeInTheDocument();
  });

  it("keeps replies when the post they answer is deleted", () => {
    const { deliver } = renderFeed(rahul);
    const quiz = post("quiz");
    const answer = finalizeEvent(
      { kind: 1, created_at: 2, tags: replyTags(quiz), content: "count me in" },
      rahul,
    );
    deliver(quiz, answer);
    deliver(signDeletion(quiz, meera));
    expect(screen.queryByText("quiz")).not.toBeInTheDocument();
    expect(screen.getByText("count me in")).toBeInTheDocument();
    expect(screen.getByText("In reply to a post outside this feed")).toBeInTheDocument();
  });
});
