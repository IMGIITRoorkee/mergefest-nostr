import { beforeEach, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Event, Relay } from "nostr-tools";
import { Composer } from "../src/components/Composer";
import { RelayStatus } from "../src/components/RelayStatus";
import { storedKeySigner } from "../src/lib/signer";
import { publicKeyOf, newSecretKey } from "../src/lib/keys";
import { recordResult, resetPostStatus } from "../src/lib/postStatus";
import { FakeRelay } from "./fakeRelay";

const post: Event = {
  id: "f".repeat(64),
  pubkey: "a".repeat(64),
  created_at: 1000,
  kind: 1,
  tags: [],
  content: "Hi",
  sig: "",
};

beforeEach(() => resetPostStatus());

it("shows which relays took a post, and retries only the ones that didn't", async () => {
  const user = userEvent.setup();
  const onRetry = vi.fn();
  render(<RelayStatus event={post} onRetry={onRetry} />);
  expect(screen.queryByText(/Sent to/)).not.toBeInTheDocument();

  act(() => {
    recordResult(post.id, "ws://localhost:8000/", { status: "accepted" });
    recordResult(post.id, "ws://localhost:8001/", { status: "offline" });
    recordResult(post.id, "ws://localhost:8002/", { status: "refused", message: "blocked" });
  });
  expect(screen.getByText("Sent to 1 of 3 relays")).toBeInTheDocument();
  expect(screen.getByText(/localhost:8002\/: refused \(blocked\)/)).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Retry the 2 failed relays" }));
  expect(onRetry).toHaveBeenCalledWith(post, ["ws://localhost:8001/", "ws://localhost:8002/"]);

  // It survives a reload.
  resetPostStatus();
  render(<RelayStatus event={post} />);
  expect(screen.getAllByText("Sent to 1 of 3 relays")).toHaveLength(2);
});

it("sends posts through publishPost when there is one", async () => {
  const user = userEvent.setup();
  const key = newSecretKey();
  const relay = new FakeRelay();
  const publishPost = vi.fn(async () => {});
  render(
    <Composer
      relay={relay as unknown as Relay}
      signer={storedKeySigner(key)}
      pubkey={publicKeyOf(key)}
      connected
      publishPost={publishPost}
    />,
  );
  await user.type(screen.getByLabelText("New post"), "To every relay");
  await user.click(screen.getByRole("button", { name: "Post" }));
  expect(publishPost).toHaveBeenCalledTimes(1);
  expect(relay.published).toHaveLength(0);
  expect(screen.getByLabelText("New post")).toHaveValue("");
});
