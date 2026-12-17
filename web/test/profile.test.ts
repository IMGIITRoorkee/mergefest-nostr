import type { Event } from "nostr-tools";
import { describe, expect, it } from "vitest";
import {
  MAX_ABOUT_LENGTH,
  MAX_NAME_LENGTH,
  buildProfileContent,
  countGraphemes,
  isNewerProfileEvent,
  isValidHttpsUrl,
  nextProfileTimestamp,
  parseRawProfile,
  validateProfileDraft,
} from "../src/lib/profile";

// Pure ASCII escapes so file encoding never corrupts non-ASCII test strings.
const HINDI_WORD = "\u0939\u093f\u0928\u094d\u0926\u0940"; // हिन्दी
const HINDI_KSHA = "\u0915\u094d\u0937"; // क्ष
const FAMILY_EMOJI = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466}"; // 👨‍👩‍👧‍👦
const NAMASTE_EMOJI = "\u0928\u092e\u0938\u094d\u0924\u0947 \u{1f60a}"; // नमस्ते 😊

function makeEvent(overrides: Partial<Event> = {}): Event {
  return {
    id: "b".repeat(64),
    pubkey: "a".repeat(64),
    created_at: 1000,
    kind: 0,
    tags: [],
    content: "{}",
    sig: "c".repeat(128),
    ...overrides,
  };
}

describe("countGraphemes", () => {
  it("counts Hindi conjuncts and compound emoji as single user-perceived characters", () => {
    expect(countGraphemes("")).toBe(0);
    expect(countGraphemes(HINDI_WORD)).toBe(2);
    expect(countGraphemes(FAMILY_EMOJI)).toBe(1);
    expect(countGraphemes(NAMASTE_EMOJI)).toBe(5);
  });
});

describe("isValidHttpsUrl", () => {
  it("accepts only valid https:// URLs with a hostname", () => {
    expect(isValidHttpsUrl("https://example.com/pic.png")).toBe(true);
    expect(isValidHttpsUrl("http://example.com/pic.png")).toBe(false);
    expect(isValidHttpsUrl("javascript:alert(1)")).toBe(false);
    expect(isValidHttpsUrl("not-a-url")).toBe(false);
    expect(isValidHttpsUrl("https://")).toBe(false);
  });
});

describe("validateProfileDraft", () => {
  it("allows values right at the grapheme limit and rejects anything over", () => {
    const okName = FAMILY_EMOJI.repeat(MAX_NAME_LENGTH);
    const tooLongName = FAMILY_EMOJI.repeat(MAX_NAME_LENGTH + 1);
    expect(validateProfileDraft({ name: okName, about: "", picture: "" }).name).toBeUndefined();
    expect(validateProfileDraft({ name: tooLongName, about: "", picture: "" }).name).toBeDefined();

    const okAbout = HINDI_KSHA.repeat(MAX_ABOUT_LENGTH);
    const tooLongAbout = HINDI_KSHA.repeat(MAX_ABOUT_LENGTH + 1);
    expect(validateProfileDraft({ name: "", about: okAbout, picture: "" }).about).toBeUndefined();
    expect(
      validateProfileDraft({ name: "", about: tooLongAbout, picture: "" }).about,
    ).toBeDefined();
  });

  it("rejects non-https picture URLs", () => {
    const errors = validateProfileDraft({
      name: "Asha",
      about: "Student",
      picture: "http://example.com/avatar.png",
    });
    expect(errors.picture).toBeDefined();
  });
});

describe("buildProfileContent", () => {
  it("preserves unknown fields like website, nip05, and banner", () => {
    const raw = {
      name: "Old Name",
      website: "https://example.org",
      nip05: "asha@iitr.ac.in",
      banner: "https://example.org/banner.png",
      lud16: "asha@getalby.com",
    };
    const merged = JSON.parse(
      buildProfileContent(raw, {
        name: "  New Name  ",
        about: "CS undergrad",
        picture: "https://example.org/pic.png",
      }),
    );

    expect(merged).toEqual({
      name: "New Name",
      about: "CS undergrad",
      picture: "https://example.org/pic.png",
      website: "https://example.org",
      nip05: "asha@iitr.ac.in",
      banner: "https://example.org/banner.png",
      lud16: "asha@getalby.com",
    });
  });

  it("removes cleared editable fields without touching unknown fields", () => {
    const raw = {
      name: "Old Name",
      about: "Old Bio",
      website: "https://example.org",
    };
    const merged = JSON.parse(
      buildProfileContent(raw, { name: "Old Name", about: "   ", picture: "" }),
    );
    expect(merged).toEqual({
      name: "Old Name",
      website: "https://example.org",
    });
  });
});

describe("parseRawProfile", () => {
  it("returns null for malformed JSON or non-object content", () => {
    expect(parseRawProfile(makeEvent({ content: "{broken" }))).toBeNull();
    expect(parseRawProfile(makeEvent({ content: "[]" }))).toBeNull();
    expect(parseRawProfile(makeEvent({ content: '"hello"' }))).toBeNull();
  });
});

describe("timestamp and ordering helpers", () => {
  it("bumps created_at strictly past the previous profile timestamp", () => {
    expect(nextProfileTimestamp(null, 1000)).toBe(1000);
    expect(nextProfileTimestamp(1000, 1000)).toBe(1001);
    expect(nextProfileTimestamp(1005, 1000)).toBe(1006);
    expect(nextProfileTimestamp(900, 1000)).toBe(1000);
  });

  it("uses created_at first and lower event id as the tie-breaker", () => {
    const current = makeEvent({ created_at: 1000, id: "b".repeat(64) });
    expect(isNewerProfileEvent(makeEvent({ created_at: 1001, id: "f".repeat(64) }), current)).toBe(
      true,
    );
    expect(isNewerProfileEvent(makeEvent({ created_at: 999, id: "0".repeat(64) }), current)).toBe(
      false,
    );
    expect(isNewerProfileEvent(makeEvent({ created_at: 1000, id: "a".repeat(64) }), current)).toBe(
      true,
    );
    expect(isNewerProfileEvent(makeEvent({ created_at: 1000, id: "c".repeat(64) }), current)).toBe(
      false,
    );
  });
});
