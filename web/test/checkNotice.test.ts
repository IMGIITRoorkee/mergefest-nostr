import { describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { MAX_LIST_AGE_MS, checkNotice } from "../src/lib/checkNotice";
import type { SavedList } from "../src/lib/savedMembers";
import type { MemberRole } from "../src/lib/handles";
import { secretKey, signedPost } from "./noticeText";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const post = signedPost("Maths mid-sem is on Monday, 10 am, LHC.");
const list = (ageMs: number, byKey: Record<string, string> = { [post.pubkey]: "maths" }) =>
  ({ fetchedAt: NOW - ageMs, byKey }) satisfies SavedList<string>;
const roles: SavedList<MemberRole> = { fetchedAt: NOW, byKey: { [post.pubkey]: "department" } };

describe("checkNotice", () => {
  it("is real with a list from today", () => {
    expect(checkNotice(post, list(0), roles, NOW)).toMatchObject({
      verdict: "real",
      handle: "maths",
      role: "department",
    });
  });

  it("leaves out a role that comes from a roles list over 7 days old", () => {
    const oldRoles = { ...roles, fetchedAt: NOW - 8 * DAY };
    const check = checkNotice(post, list(0), oldRoles, NOW);
    expect(check).toMatchObject({ verdict: "real", handle: "maths" });
    expect(check).not.toHaveProperty("role", "department");
  });

  it("is still real with a list exactly 7 days old", () => {
    expect(checkNotice(post, list(MAX_LIST_AGE_MS), roles, NOW).verdict).toBe("real");
  });

  it.each([
    ["8 days", 8 * DAY],
    ["31 days", 31 * DAY],
  ])("can't tell with a list %s old, but says whose key it was", (_, age) => {
    expect(checkNotice(post, list(age), roles, NOW)).toMatchObject({
      verdict: "cant-tell",
      reason: "old-list",
      handle: "maths",
    });
  });

  it("can't tell when the list is from well in the future (a wrong phone clock)", () => {
    expect(checkNotice(post, list(-2 * DAY), roles, NOW)).toMatchObject({
      verdict: "cant-tell",
      reason: "old-list",
    });
  });

  it("can't tell when this phone has no list", () => {
    expect(checkNotice(post, null, null, NOW)).toMatchObject({
      verdict: "cant-tell",
      reason: "no-list",
    });
  });

  it("can't tell when the key isn't a member", () => {
    const stranger = signedPost("Maths mid-sem postponed", [], generateSecretKey());
    expect(checkNotice(stranger, list(0), roles, NOW)).toMatchObject({
      verdict: "cant-tell",
      reason: "unknown-key",
    });
  });

  it("can't tell for something signed that isn't a post", () => {
    const profile = finalizeEvent({ kind: 0, created_at: 1, tags: [], content: "{}" }, secretKey);
    expect(checkNotice(profile, list(0), roles, NOW)).toMatchObject({ reason: "not-a-post" });
  });

  it("is not valid when the text was changed after signing", () => {
    const changed = { ...signedPost("Mid-sem on Monday"), content: "Mid-sem postponed" };
    expect(checkNotice(changed, list(0), roles, NOW)).toEqual({ verdict: "not-valid" });
  });

  it("is not valid with another notice's signature", () => {
    const other = signedPost("Quiz on Friday");
    const swapped = { ...signedPost("Mid-sem postponed"), sig: other.sig };
    expect(checkNotice(swapped, list(0), roles, NOW)).toEqual({ verdict: "not-valid" });
  });

  it("is not valid when the code couldn't be read", () => {
    expect(checkNotice(null, list(0), roles, NOW)).toEqual({ verdict: "not-valid" });
  });
});
