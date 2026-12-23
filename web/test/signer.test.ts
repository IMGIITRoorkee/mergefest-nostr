import { afterEach, describe, expect, it, vi } from "vitest";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type EventTemplate,
} from "nostr-tools";
import {
  extensionSigner,
  extensionWasChosen,
  forgetSignerChoice,
  rememberExtensionChoice,
  storedKeySigner,
} from "../src/lib/signer";

afterEach(() => {
  delete window.nostr;
});

const template = {
  kind: 1,
  created_at: 1_765_000_000,
  tags: [],
  content: "Hello from a signer",
};

describe("signers", () => {
  it("signs an event with a stored key", async () => {
    const secretKey = generateSecretKey();
    const signer = storedKeySigner(secretKey);
    const event = await signer.signEvent(template);

    expect(await signer.getPublicKey()).toBe(getPublicKey(secretKey));
    expect(verifyEvent(event)).toBe(true);
  });

  it("uses the browser extension API without storing its key", async () => {
    const secretKey = generateSecretKey();
    const extension = {
      getPublicKey: vi.fn(async () => getPublicKey(secretKey)),
      signEvent: vi.fn(async (event: EventTemplate) => finalizeEvent(event, secretKey)),
    };
    window.nostr = extension;

    const signer = extensionSigner();
    const event = await signer.signEvent(template);

    expect(await signer.getPublicKey()).toBe(getPublicKey(secretKey));
    expect(extension.signEvent).toHaveBeenCalledWith(template);
    expect(verifyEvent(event)).toBe(true);
    expect(localStorage.length).toBe(0);
  });

  it("explains when no browser extension is installed", () => {
    expect(() => extensionSigner(undefined)).toThrow("No Nostr browser extension was found");
  });

  it("passes through a rejected extension permission request", async () => {
    window.nostr = {
      getPublicKey: vi.fn(async () => {
        throw new Error("User rejected");
      }),
      signEvent: vi.fn(),
    };

    await expect(extensionSigner().getPublicKey()).rejects.toThrow("User rejected");
  });

  it("remembers the extension choice without saving a key", () => {
    rememberExtensionChoice();
    expect(extensionWasChosen()).toBe(true);
    expect(localStorage.getItem("chaupal-signer")).toBe("extension");
    expect(localStorage.getItem("chaupal:secret-key")).toBeNull();

    forgetSignerChoice();
    expect(extensionWasChosen()).toBe(false);
  });
});
