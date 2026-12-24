import { describe, expect, it } from "vitest";
import { verifyEvent, type Event } from "nostr-tools";
import { encode } from "uqr";
import jsQR from "jsqr";
import {
  MAX_QR_VERSION,
  QR_ECC,
  fromBase64Url,
  noticeLink,
  packEvent,
  readHash,
  shortCode,
  toBase64Url,
  unpackEvent,
} from "../src/lib/noticeCode";
import { sampleText, signedPost } from "./noticeText";

const ORIGIN = "https://chaupal.example";

/** Just the event's fields: nostr-tools also marks events it has checked with a symbol. */
function fields(event: Event | null) {
  if (!event) return null;
  const { id, pubkey, created_at, kind, tags, content, sig } = event;
  return { id, pubkey, created_at, kind, tags, content, sig };
}

async function roundTrip(event: Event) {
  const link = await noticeLink(event, ORIGIN);
  expect(link.offline).toBe(true);
  const scanned = await readHash(new URL(link.url).hash);
  if (scanned.type !== "full") throw new Error("expected a full code");
  return fields(scanned.event);
}

/** Draw the QR code as pixels and read it back, as a phone camera would. */
function scan(text: string): string | null {
  const qr = encode(text, { ecc: QR_ECC, maxVersion: MAX_QR_VERSION, border: 4 });
  const scale = 4;
  const width = qr.size * scale;
  const pixels = new Uint8ClampedArray(width * width * 4);
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < width; x++) {
      const value = qr.data[Math.floor(y / scale)][Math.floor(x / scale)] ? 0 : 255;
      pixels.set([value, value, value, 255], (y * width + x) * 4);
    }
  }
  return jsQR(pixels, width, width)?.data ?? null;
}

async function fits(language: "en" | "hi", length: number): Promise<boolean> {
  return (await noticeLink(signedPost(sampleText(language, length)), ORIGIN)).offline;
}

/** The longest notice that still fits, found by bisection: `length` fits, one more doesn't. */
async function longest(language: "en" | "hi"): Promise<number> {
  let fitsAt = 1;
  let failsAt = 3000;
  expect(await fits(language, fitsAt)).toBe(true);
  expect(await fits(language, failsAt)).toBe(false);
  while (failsAt - fitsAt > 1) {
    const middle = Math.floor((fitsAt + failsAt) / 2);
    if (await fits(language, middle)) fitsAt = middle;
    else failsAt = middle;
  }
  return fitsAt;
}

describe("notice codes", () => {
  it.each([
    ["English", "General quiz this Friday, 6 pm, LHC."],
    ["Hindi", "गणित की मध्य सत्र परीक्षा सोमवार को होगी।"],
    ["mixed, with emoji and new lines", "Maths mid-sem: सोमवार 10 am 📚\nLHC 001\n\n— Dept"],
    ["empty", ""],
  ])("keeps a %s post exactly, so its signature still checks", async (_, content) => {
    const event = signedPost(content);
    const back = await roundTrip(event);
    expect(back).toEqual(fields(event));
    expect(verifyEvent({ ...back! })).toBe(true);
  });

  it("keeps tags", async () => {
    const event = signedPost("Quiz", [
      ["t", "quiz"],
      ["t", "प्रश्नोत्तरी"],
      ["e", "a".repeat(64), "", "root"],
    ]);
    expect(await roundTrip(event)).toEqual(fields(event));
  });

  it("is a link a phone camera can read back", async () => {
    const event = signedPost("गणित की परीक्षा सोमवार को, LHC 10 am");
    const link = await noticeLink(event, ORIGIN);
    expect(link.url.startsWith(`${ORIGIN}/#v1.`)).toBe(true);
    expect(scan(link.url)).toBe(link.url);
  });

  it.each(["en", "hi"] as const)(
    "fits the longest %s notice, and switches to a short link one letter later",
    async (language) => {
      const max = await longest(language);
      // Recorded in the pull request; a change to the format should be a conscious one.
      console.info(`longest ${language} notice that fits: ${max} characters`);
      expect(max).toBeGreaterThan(language === "en" ? 350 : 150);

      const longestEvent = signedPost(sampleText(language, max));
      const fitted = await noticeLink(longestEvent, ORIGIN);
      expect(fitted).toMatchObject({ offline: true, version: MAX_QR_VERSION });
      expect(scan(fitted.url)).toBe(fitted.url);
      expect(await roundTrip(longestEvent)).toEqual(fields(longestEvent));

      const tooLong = signedPost(sampleText(language, max + 1));
      const fallback = await noticeLink(tooLong, ORIGIN);
      expect(fallback.offline).toBe(false);
      expect(fallback.url).toBe(`${ORIGIN}/#n1.${tooLong.id}`);
      expect(fallback.version).toBeLessThan(MAX_QR_VERSION);
      expect(scan(fallback.url)).toBe(fallback.url);
      expect(await readHash(new URL(fallback.url).hash)).toEqual({ type: "id", id: tooLong.id });
    },
  );

  it.each([
    ["kind", 2],
    ["created_at", 5],
    ["pubkey", 20],
    ["signature", 70],
    ["text", -3],
  ])("fails the signature check when one byte of the %s is changed", async (_, offset) => {
    const event = signedPost("Maths mid-sem is on Monday, 10 am, LHC.");
    const bytes = (await packEvent(event))!;
    const at = offset < 0 ? bytes.length + offset : offset;
    bytes[at] ^= 0x01;
    const back = await unpackEvent(bytes);
    // Either it can't even be read, or it reads as a different event that isn't signed.
    if (back) expect(verifyEvent(back)).toBe(false);
  });

  it.each([
    ["garbled", "#v1.!!!not-base64!!!"],
    ["cut short", "#v1.AQAAAQ"],
    ["an unknown version", `#v1.${toBase64Url(new Uint8Array(120).fill(9))}`],
    ["a bad id", "#n1.xyz"],
  ])("reads a %s code as damaged, without throwing", async (_, hash) => {
    const scanned = await readHash(hash);
    if (scanned.type === "full") expect(scanned.event).toBeNull();
    else expect(scanned).toEqual({ type: "id", id: null });
  });

  it("encodes base64url both ways", () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes);
    expect(fromBase64Url("a")).toBeNull();
  });

  it("prints the first 8 characters of the id as the short code", () => {
    expect(shortCode("a3f91c07" + "0".repeat(56))).toBe("a3f9 1c07");
  });
});
