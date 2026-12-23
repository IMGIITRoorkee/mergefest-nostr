import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { finalizeEvent, generateSecretKey, getPublicKey, Relay, verifyEvent } from "nostr-tools";
import { expect, it, vi } from "vitest";
import { Composer } from "../src/components/Composer";
import { EditProfile } from "../src/components/EditProfile";
import { buildLikeEvent } from "../src/lib/posts";
import { ACCOUNT_CHANGED_MESSAGE, extensionSigner } from "../src/lib/signer";

const secretKey = generateSecretKey();
const pubkey = getPublicKey(secretKey);

/** A fake NIP-07 extension that signs with a key the app never sees. */
function fakeExtension() {
  window.nostr = {
    getPublicKey: async () => pubkey,
    signEvent: async (template) => finalizeEvent(template, secretKey),
  };
  return extensionSigner();
}

const post = finalizeEvent(
  { kind: 1, content: "Example", tags: [], created_at: 1 },
  generateSecretKey(),
);

it("signs a like through an extension", async () => {
  const like = await buildLikeEvent(post, fakeExtension());
  expect(like.kind).toBe(7);
  expect(like.pubkey).toBe(pubkey);
  expect(verifyEvent(like)).toBe(true);
  expect(like.tags).toEqual(
    expect.arrayContaining([
      ["e", post.id],
      ["p", post.pubkey],
    ]),
  );
});

it("signs a reply through an extension", async () => {
  const relay = new Relay("ws://localhost:8000");
  const publish = vi.spyOn(relay, "publish").mockResolvedValue("");
  render(
    <Composer
      relay={relay}
      signer={fakeExtension()}
      pubkey={pubkey}
      connected
      reply={{ parent: post, close: vi.fn() }}
    />,
  );
  fireEvent.change(screen.getByLabelText("New reply"), { target: { value: "Agreed!" } });
  fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
  await waitFor(() => expect(publish).toHaveBeenCalledOnce());
  const event = publish.mock.calls[0][0];
  expect(verifyEvent(event)).toBe(true);
  expect(event.pubkey).toBe(pubkey);
  expect(event.tags.some((tag) => tag[0] === "e" && tag[1] === post.id)).toBe(true);
});

it("signs a profile edit through an extension", async () => {
  const relay = new Relay("ws://localhost:8000");
  vi.spyOn(relay, "connected", "get").mockReturnValue(true);
  const subscribe = vi
    .spyOn(relay, "subscribe")
    .mockImplementation((filters, params) => relay.prepareSubscription(filters, params));
  const publish = vi.spyOn(relay, "publish").mockResolvedValue("");
  render(
    <EditProfile
      relay={relay}
      signer={fakeExtension()}
      pubkey={pubkey}
      connected
      onClose={vi.fn()}
    />,
  );
  // Let the "loading your profile" step finish.
  subscribe.mock.calls[0][1].oneose?.();
  fireEvent.change(await screen.findByLabelText(/Display name/), { target: { value: "Meera" } });
  fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
  await waitFor(() => expect(publish).toHaveBeenCalledOnce());
  const event = publish.mock.calls[0][0];
  expect(event.kind).toBe(0);
  expect(event.pubkey).toBe(pubkey);
  expect(verifyEvent(event)).toBe(true);
  expect(JSON.parse(event.content).name).toBe("Meera");
});

it("rejects events after the extension switches accounts", async () => {
  let active = generateSecretKey();
  window.nostr = {
    getPublicKey: async () => getPublicKey(active),
    signEvent: async (template) => finalizeEvent(template, active),
  };
  const signer = extensionSigner();
  const signedInAs = await signer.getPublicKey();
  const template = { kind: 1, content: "Example", tags: [], created_at: 1 };
  expect((await signer.signEvent(template)).pubkey).toBe(signedInAs);
  active = generateSecretKey();
  await expect(signer.signEvent(template)).rejects.toThrow(ACCOUNT_CHANGED_MESSAGE);
});
