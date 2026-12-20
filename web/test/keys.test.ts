import { describe, expect, it } from "vitest";
import { nip19 } from "nostr-tools";
import { bytesToHex } from "nostr-tools/utils";
import {
  decryptSecretKey,
  encryptSecretKey,
  forgetSecretKey,
  loadSecretKey,
  newSecretKey,
  parseSecretKey,
  saveSecretKey,
  shortKey,
} from "../src/lib/keys";

describe("keys", () => {
  it("saves, loads and forgets a key", () => {
    const key = newSecretKey();
    expect(loadSecretKey()).toBeNull();
    saveSecretKey(key);
    expect(loadSecretKey()).toEqual(key);
    forgetSecretKey();
    expect(loadSecretKey()).toBeNull();
  });

  it("ignores a damaged saved key instead of crashing", () => {
    localStorage.setItem("chaupal:secret-key", "not a key");
    expect(loadSecretKey()).toBeNull();
  });

  it("reads a pasted nsec or hex key", () => {
    const key = newSecretKey();
    expect(parseSecretKey(nip19.nsecEncode(key))).toEqual(key);
    expect(parseSecretKey(`  ${bytesToHex(key).toUpperCase()}\n`)).toEqual(key);
  });

  it("refuses things that aren't secret keys", () => {
    for (const text of ["", "hello", "nsec1abc", nip19.npubEncode("a".repeat(64))]) {
      expect(() => parseSecretKey(text)).toThrow("doesn't look like a secret key");
    }
  });

  it("shortens a public key", () => {
    expect(shortKey("a".repeat(64))).toMatch(/^npub1.{5}….{4}$/);
  });

  it("encrypts and decrypts a secret key with NIP-49", () => {
    const key = newSecretKey();
    const backup = encryptSecretKey(key, "campus-chai-42", 12);
    expect(backup.startsWith("ncryptsec1")).toBe(true);
    expect(decryptSecretKey(backup, "campus-chai-42")).toEqual(key);
    expect(decryptSecretKey(`  ${backup}\n`, "campus-chai-42")).toEqual(key);

    const exactMin = encryptSecretKey(key, "ten-chars!", 12);
    expect(decryptSecretKey(exactMin, "ten-chars!")).toEqual(key);
  });

  it("refuses short passwords when creating a backup", () => {
    const key = newSecretKey();
    expect(() => encryptSecretKey(key, "")).toThrow("Enter a password");
    for (const shortPassword of ["1", "1234", "123456789", "          "]) {
      expect(() => encryptSecretKey(key, shortPassword)).toThrow("at least 10 characters");
    }
  });

  it("fails clearly with a wrong password or invalid backup", () => {
    const key = newSecretKey();
    const backup = encryptSecretKey(key, "right-password", 12);
    expect(() => decryptSecretKey(backup, "wrong-password")).toThrow("Wrong password");
    expect(() => decryptSecretKey("not-a-backup", "right-password")).toThrow(
      "doesn't look like an encrypted backup",
    );
    expect(() => decryptSecretKey(backup, "")).toThrow("Enter the password");
  });
});
