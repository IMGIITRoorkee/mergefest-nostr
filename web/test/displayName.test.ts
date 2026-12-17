import { describe, expect, it } from "vitest";
import { sanitizeProfile } from "../src/lib/displayName";
import type { Handles, Roles } from "../src/lib/handles";
import type { Profile } from "../src/lib/posts";

const OFFICIAL_PK = "official-pubkey";
const IMPOSTOR_PK = "impostor-pubkey";

const handles: Handles = new Map([
  [OFFICIAL_PK, "mathsdept"],
  [IMPOSTOR_PK, "dev"],
]);

const roles: Roles = new Map([
  [OFFICIAL_PK, "department"],
  [IMPOSTOR_PK, "student"],
]);

const profiles: Record<string, Profile> = {
  [OFFICIAL_PK]: { name: "Department of Mathematics", createdAt: 100 },
  [IMPOSTOR_PK]: { name: "Department of Mathematics", createdAt: 50 },
};

describe("sanitizeProfile", () => {
  it("strips an impostor name matching an official profile name", () => {
    const result = sanitizeProfile(IMPOSTOR_PK, profiles[IMPOSTOR_PK], handles, profiles, roles);
    expect(result?.name).toBeUndefined();
  });

  it("strips Cyrillic homoglyph, invisible, and bidi lookalikes", () => {
    const tricky = [
      "Dep\u0430rtment of M\u0430thematics",
      "Department\u200bof Mathematics",
      "Department of Mathematics\u202e",
      "mathsdept",
      "Dev \u2713",
    ];
    for (const name of tricky) {
      const result = sanitizeProfile(
        IMPOSTOR_PK,
        { name, createdAt: 50 },
        handles,
        profiles,
        roles,
      );
      expect(result?.name).toBeUndefined();
    }
  });

  it("lets the official account keep its own name", () => {
    const result = sanitizeProfile(OFFICIAL_PK, profiles[OFFICIAL_PK], handles, profiles, roles);
    expect(result?.name).toBe("Department of Mathematics");
  });

  it("allows ordinary names and Hindi names with ZWJ/ZWNJ joiners", () => {
    const allowed = [
      "Maths Lover",
      "Aarav Sharma",
      "\u0930\u093e\u0939\u0941\u0932",
      "\u0915\u094d\u200d\u0937",
      "\u0936\u094d\u200c\u0930\u0940",
    ];
    for (const name of allowed) {
      const result = sanitizeProfile(
        IMPOSTOR_PK,
        { name, createdAt: 50 },
        handles,
        profiles,
        roles,
      );
      expect(result?.name).toBe(name);
    }
  });
});
