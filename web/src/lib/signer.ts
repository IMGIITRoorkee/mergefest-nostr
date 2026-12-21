import { finalizeEvent, getPublicKey, type Event, type EventTemplate } from "nostr-tools";

/** A way to identify an account and ask it to sign a Nostr event. */
export type Signer = {
  kind: "stored" | "extension";
  getPublicKey(): Promise<string>;
  signEvent(event: EventTemplate): Promise<Event>;
};

const CHOICE_KEY = "chaupal-signer";

export function rememberExtensionChoice(): void {
  try {
    localStorage.setItem(CHOICE_KEY, "extension");
  } catch {
    // The extension still works for this session if browser storage is unavailable.
  }
}

export function forgetSignerChoice(): void {
  try {
    localStorage.removeItem(CHOICE_KEY);
  } catch {
    // The extension still works for this session if browser storage is unavailable.
  }
}

export function extensionWasChosen(): boolean {
  try {
    return localStorage.getItem(CHOICE_KEY) === "extension";
  } catch {
    return false;
  }
}

/** NIP-07 API exposed by browser wallet extensions such as nos2x and Alby. */
export type NostrExtension = {
  getPublicKey(): Promise<string>;
  signEvent(event: EventTemplate): Promise<Event>;
};

declare global {
  interface Window {
    nostr?: NostrExtension;
  }
}

export function storedKeySigner(secretKey: Uint8Array): Signer {
  return {
    kind: "stored",
    async getPublicKey() {
      return getPublicKey(secretKey);
    },
    async signEvent(event) {
      return finalizeEvent(event, secretKey);
    },
  };
}

export const ACCOUNT_CHANGED_MESSAGE =
  "Your extension is on a different account. Log out and sign in again.";

export function extensionSigner(
  extension: NostrExtension | undefined = window.nostr,
  signedInAs?: string,
): Signer {
  if (!extension) {
    throw new Error(
      "No Nostr browser extension was found. Install an extension such as nos2x or Alby.",
    );
  }
  let expected = signedInAs;
  return {
    kind: "extension",
    async getPublicKey() {
      const key = await extension.getPublicKey();
      expected ??= key;
      return key;
    },
    async signEvent(event) {
      const signed = await extension.signEvent(event);
      if (expected && signed.pubkey !== expected) throw new Error(ACCOUNT_CHANGED_MESSAGE);
      return signed;
    },
  };
}
