// Your key is who you are on Nostr. The secret key signs your posts, and the public key
// (shown as "npub1...") is how everyone else knows it was you.
//
// For now the secret key is kept in this browser's localStorage. That's simple, but any
// script on the page could read it, so a better way is one of the open issues.

import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import * as nip49 from "nostr-tools/nip49";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";

const STORAGE_KEY = "chaupal:secret-key";

export const MIN_BACKUP_PASSWORD_LENGTH = 10;

export function newSecretKey(): Uint8Array {
  return generateSecretKey();
}

export function loadSecretKey(): Uint8Array | null {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (!saved || !/^[0-9a-f]{64}$/.test(saved)) return null;
  return hexToBytes(saved);
}

export function saveSecretKey(secretKey: Uint8Array): void {
  localStorage.setItem(STORAGE_KEY, bytesToHex(secretKey));
}

export function forgetSecretKey(): void {
  localStorage.removeItem(STORAGE_KEY);
}

export function publicKeyOf(secretKey: Uint8Array): string {
  return getPublicKey(secretKey);
}

/** Read a secret key someone pasted: either "nsec1..." or 64 hex characters. */
export function parseSecretKey(text: string): Uint8Array {
  const value = text.trim();
  if (value.startsWith("nsec1")) {
    try {
      const decoded = nip19.decode(value);
      if (decoded.type === "nsec") return decoded.data;
    } catch {
      // Fall through to the error below.
    }
  } else if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return hexToBytes(value.toLowerCase());
  }
  throw new Error("That doesn't look like a secret key. It should start with nsec1.");
}

/** A public key shortened for display, like "npub1abcd…wxyz". */
export function shortKey(pubkey: string): string {
  const npub = nip19.npubEncode(pubkey);
  return `${npub.slice(0, 10)}…${npub.slice(-4)}`;
}

/** Encode a public key as "npub1...". */
export function encodePublicKey(pubkey: string): string {
  return nip19.npubEncode(pubkey);
}
export function decodePublicKey(text: string): string | null {
  const v = text.trim();
  if (/^[0-9a-fA-F]{64}$/.test(v)) return v.toLowerCase();
  if (v.toLowerCase().startsWith("npub1")) {
    try {
      const d = nip19.decode(v.toLowerCase());
      if (d.type === "npub") return d.data;
    } catch {
      return null;
    }
  }
  return null;
}

/** Encode a secret key as "nsec1...". Only call when the user asks to reveal it. */
export function encodeSecretKey(secretKey: Uint8Array): string {
  return nip19.nsecEncode(secretKey);
}

/** Encrypt a secret key with a password (NIP-49), returning an "ncryptsec1..." string. */
export function encryptSecretKey(secretKey: Uint8Array, password: string, logn?: number): string {
  if (!password) {
    throw new Error("Enter a password to protect your backup.");
  }
  if (password.trim().length < MIN_BACKUP_PASSWORD_LENGTH) {
    throw new Error(
      `Use at least ${MIN_BACKUP_PASSWORD_LENGTH} characters (a few words as a passphrase works well).`,
    );
  }
  return logn === undefined
    ? nip49.encrypt(secretKey, password)
    : nip49.encrypt(secretKey, password, logn);
}

/** Decrypt a NIP-49 backup ("ncryptsec1...") with its password. */
export function decryptSecretKey(encrypted: string, password: string): Uint8Array {
  const value = encrypted.trim();
  if (!value.startsWith("ncryptsec1")) {
    throw new Error("That doesn't look like an encrypted backup. It should start with ncryptsec1.");
  }
  if (!password) {
    throw new Error("Enter the password for this backup.");
  }
  try {
    return nip49.decrypt(value, password);
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (/invalid tag|password|decryption|mac|auth/i.test(message)) {
      throw new Error("Wrong password. Check it and try again.", { cause: err });
    }
    throw new Error(
      "That encrypted backup looks damaged or incomplete. Check the file or pasted text.",
      { cause: err },
    );
  }
}
