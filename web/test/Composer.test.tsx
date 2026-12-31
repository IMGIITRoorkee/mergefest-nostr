import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { finalizeEvent, type Relay } from "nostr-tools";
import { Composer, draftStorageKey } from "../src/components/Composer";
import { newSecretKey, publicKeyOf } from "../src/lib/keys";
import { authenticate } from "../src/lib/relay";
import { FakeRelay } from "./fakeRelay";

async function signedIn(relay: FakeRelay, key: Uint8Array) {
  const socket = Object.assign(relay, {
    openSubs: new Map(),
    auth: async () => "",
  }) as unknown as Relay;
  authenticate(socket, key);
  await socket.onauth!({ kind: 22242, content: "", created_at: 0, tags: [] });
}

describe("Composer", () => {
  it("offers only public posting when there is no AUTH challenge", () => {
    render(
      <Composer relay={new FakeRelay() as unknown as Relay} secretKey={newSecretKey()} connected />,
    );
    expect(screen.queryByLabelText("Members only")).toBeNull();
  });
  it("keeps the draft but won't post while disconnected", async () => {
    const user = userEvent.setup();
    const relay = new FakeRelay();
    const secretKey = newSecretKey();
    const composer = (connected: boolean) => (
      <Composer relay={relay as unknown as Relay} secretKey={secretKey} connected={connected} />
    );
    const { rerender } = render(composer(true));
    const box = screen.getByLabelText("New post");
    const button = screen.getByRole("button", { name: "Post" });
    await user.type(box, "Quiz on");
    expect(button).toBeEnabled();
    expect(screen.queryByText(/You're offline/)).not.toBeInTheDocument();

    rerender(composer(false));
    expect(button).toBeDisabled();
    expect(screen.getByText(/You're offline/)).toBeInTheDocument();
    await user.type(box, " Friday");
    await user.click(button);
    expect(relay.published).toHaveLength(0);

    rerender(composer(true));
    expect(box).toHaveValue("Quiz on Friday");
    await user.click(button);
    expect(relay.published.map((event) => event.content)).toEqual(["Quiz on Friday"]);
    expect(box).toHaveValue("");
  });

  it("keeps members-only drafts out of storage and posts only to Chaupal", async () => {
    const relay = new FakeRelay();
    const secretKey = newSecretKey();
    await signedIn(relay, secretKey);
    const publishPost = vi.fn();
    render(
      <Composer
        relay={relay as unknown as Relay}
        secretKey={secretKey}
        connected
        publishPost={publishPost}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByLabelText("Members only"));
    await user.type(screen.getByLabelText("New post"), "Residents");
    expect(localStorage.getItem(draftStorageKey(publicKeyOf(secretKey)))).toBeNull();
    await user.click(screen.getByRole("button", { name: "Post" }));
    expect(publishPost).not.toHaveBeenCalled();
    expect(relay.published[0].tags).toEqual([["members-only", "1"], ["-"]]);
  });

  it("locks replies to a members-only post to the campus relay", async () => {
    const relay = new FakeRelay();
    const secretKey = newSecretKey();
    const parent = finalizeEvent(
      { kind: 1, content: "Residents", created_at: 100, tags: [["members-only", "1"]] },
      newSecretKey(),
    );
    await signedIn(relay, secretKey);
    const publishPost = vi.fn();
    render(
      <Composer
        relay={relay as unknown as Relay}
        secretKey={secretKey}
        connected
        publishPost={publishPost}
        reply={{ parent, close: vi.fn() }}
      />,
    );
    const user = userEvent.setup();
    expect(screen.getByLabelText("Members only")).toBeChecked();
    expect(screen.getByLabelText("Members only")).toBeDisabled();
    await user.type(screen.getByLabelText("New reply"), "Thanks");
    await user.click(screen.getByRole("button", { name: "Send reply" }));
    expect(publishPost).not.toHaveBeenCalled();
    expect(relay.published[0].tags).toContainEqual(["members-only", "1"]);
    expect(relay.published[0].tags).toContainEqual(["-"]);
  });

  describe("drafts", () => {
    function setup(relay = new FakeRelay(), secretKey = newSecretKey()) {
      const user = userEvent.setup();
      const view = render(
        <Composer relay={relay as unknown as Relay} secretKey={secretKey} connected />,
      );
      return { user, relay, secretKey, view, box: screen.getByLabelText("New post") };
    }

    it("saves the draft per account and restores it after a reload", async () => {
      const { user, secretKey, view, box } = setup();
      await user.type(box, "Half a thought");
      const key = draftStorageKey(publicKeyOf(secretKey));
      expect(localStorage.getItem(key)).toBe("Half a thought");
      expect(Object.keys(localStorage)).toEqual([key]);

      view.unmount();
      setup(new FakeRelay(), secretKey);
      expect(screen.getByLabelText("New post")).toHaveValue("Half a thought");
    });

    it("never stores the secret key", async () => {
      const { user, secretKey, box } = setup();
      await user.type(box, "hello");
      const secretHex = Array.from(secretKey, (b) => b.toString(16).padStart(2, "0")).join("");
      for (const key of Object.keys(localStorage)) {
        expect(key + localStorage.getItem(key)).not.toContain(secretHex);
      }
    });

    it("shows each account its own draft", () => {
      const relay = new FakeRelay();
      const alice = newSecretKey();
      const bob = newSecretKey();
      localStorage.setItem(draftStorageKey(publicKeyOf(alice)), "from alice");
      const { view } = setup(relay, alice);
      expect(screen.getByLabelText("New post")).toHaveValue("from alice");

      view.rerender(<Composer relay={relay as unknown as Relay} secretKey={bob} connected />);
      expect(screen.getByLabelText("New post")).toHaveValue("");
      expect(localStorage.getItem(draftStorageKey(publicKeyOf(alice)))).toBe("from alice");
    });

    it("clears the draft only after the relay accepts the post", async () => {
      const { user, relay, secretKey, box } = setup();
      await user.type(box, "Mess food is great");
      await user.click(screen.getByRole("button", { name: "Post" }));
      expect(relay.published).toHaveLength(1);
      expect(box).toHaveValue("");
      expect(localStorage.getItem(draftStorageKey(publicKeyOf(secretKey)))).toBeNull();
    });

    it("keeps the draft when the relay rejects the post", async () => {
      const relay = new FakeRelay();
      relay.publish = () => Promise.reject(new Error("blocked: rate limited"));
      const { user, secretKey, box } = setup(relay);
      await user.type(box, "Try again later");
      await user.click(screen.getByRole("button", { name: "Post" }));
      expect(await screen.findByText("blocked: rate limited")).toBeInTheDocument();
      expect(box).toHaveValue("Try again later");
      expect(localStorage.getItem(draftStorageKey(publicKeyOf(secretKey)))).toBe("Try again later");
    });

    // A relay whose publish stays pending until the test accepts it.
    function slowRelay() {
      const relay = new FakeRelay();
      const original = relay.publish.bind(relay);
      let accept: () => void = () => {};
      relay.publish = (event) =>
        new Promise<string>((resolve) => {
          accept = () => void original(event).then(resolve);
        });
      return { relay, accept: () => act(async () => accept()) };
    }

    it("keeps text typed while the relay is still acknowledging a post", async () => {
      const { relay, accept } = slowRelay();
      const { user, secretKey, box } = setup(relay);
      await user.type(box, "first");
      await user.click(screen.getByRole("button", { name: "Post" }));
      // The box is read-only while posting; a change event still must not lose text.
      expect(box).toHaveAttribute("readonly");
      fireEvent.change(box, { target: { value: "first and more" } });
      await accept();
      expect(relay.published.map((e) => e.content)).toEqual(["first"]);
      expect(box).toHaveValue("first and more");
      expect(localStorage.getItem(draftStorageKey(publicKeyOf(secretKey)))).toBe("first and more");
    });

    it("does not delete a newer draft saved by another tab", async () => {
      const { relay, accept } = slowRelay();
      const { user, secretKey, box } = setup(relay);
      const key = draftStorageKey(publicKeyOf(secretKey));
      await user.type(box, "posted here");
      await user.click(screen.getByRole("button", { name: "Post" }));
      localStorage.setItem(key, "newer draft from another tab");
      await accept();
      expect(relay.published.map((e) => e.content)).toEqual(["posted here"]);
      expect(box).toHaveValue("");
      expect(localStorage.getItem(key)).toBe("newer draft from another tab");
    });

    it("keeps a reply out of the post draft", async () => {
      const user = userEvent.setup();
      const secretKey = newSecretKey();
      const key = draftStorageKey(publicKeyOf(secretKey));
      localStorage.setItem(key, "my post draft");
      const parent = finalizeEvent(
        { kind: 1, created_at: 1, tags: [], content: "parent" },
        newSecretKey(),
      );
      const relay = new FakeRelay();
      render(
        <Composer
          relay={relay as unknown as Relay}
          secretKey={secretKey}
          connected
          reply={{ parent, close: () => {} }}
        />,
      );
      const box = screen.getByLabelText("New reply");
      expect(box).toHaveValue("");
      await user.type(box, "a reply");
      expect(localStorage.getItem(key)).toBe("my post draft");
      await user.click(screen.getByRole("button", { name: "Send reply" }));
      expect(relay.published).toHaveLength(1);
      expect(localStorage.getItem(key)).toBe("my post draft");
    });

    it("still works when storage throws", async () => {
      const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("denied");
      });
      const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("quota");
      });
      try {
        const { user, relay, box } = setup();
        await user.type(box, "no storage");
        await user.click(screen.getByRole("button", { name: "Post" }));
        expect(relay.published.map((e) => e.content)).toEqual(["no storage"]);
      } finally {
        get.mockRestore();
        set.mockRestore();
      }
    });
  });

  describe("keyboard", () => {
    function setup(relay = new FakeRelay()) {
      const user = userEvent.setup();
      render(<Composer relay={relay as unknown as Relay} secretKey={newSecretKey()} connected />);
      return { user, relay, box: screen.getByLabelText("New post") };
    }

    it("posts on Ctrl+Enter and Cmd+Enter", async () => {
      const { user, relay, box } = setup();
      await user.type(box, "first{Control>}{Enter}{/Control}");
      await user.type(box, "second{Meta>}{Enter}{/Meta}");
      expect(relay.published.map((e) => e.content)).toEqual(["first", "second"]);
    });

    it("keeps plain Enter as a newline", async () => {
      const { user, relay, box } = setup();
      await user.type(box, "line one{Enter}line two");
      expect(relay.published).toHaveLength(0);
      expect(box).toHaveValue("line one\nline two");
    });

    it("ignores Ctrl+Enter while an IME is composing", () => {
      const { relay, box } = setup();
      fireEvent.change(box, { target: { value: "日本" } });
      fireEvent.keyDown(box, { key: "Enter", ctrlKey: true, isComposing: true });
      expect(relay.published).toHaveLength(0);
    });

    it("does not post twice when submitted again while sending", async () => {
      const relay = new FakeRelay();
      let calls = 0;
      let accept: () => void = () => {};
      const original = relay.publish.bind(relay);
      relay.publish = (event) =>
        new Promise<string>((resolve) => {
          calls++;
          accept = () => void original(event).then(resolve);
        });
      const { user, box } = setup(relay);
      await user.type(box, "once");
      fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
      fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
      fireEvent.submit(box.closest("form")!);
      await act(async () => accept());
      expect(calls).toBe(1);
      expect(relay.published).toHaveLength(1);
    });
  });
});
