import type { Handles, Roles } from "./handles";
import type { Profile } from "./posts";

const HOMOGLYPHS: Record<string, string> = {
  // Cyrillic lowercase
  "\u0430": "a",
  "\u0435": "e",
  "\u043e": "o",
  "\u0440": "p",
  "\u0441": "c",
  "\u0443": "y",
  "\u0445": "x",
  "\u0456": "i",
  "\u0458": "j",
  "\u0455": "s",
  "\u04bb": "h",
  "\u04cf": "i",
  "\u0432": "b",
  "\u043c": "m",
  "\u043d": "h",
  "\u0442": "t",
  "\u043a": "k",
  // Cyrillic uppercase
  "\u0410": "a",
  "\u0412": "b",
  "\u0415": "e",
  "\u041a": "k",
  "\u041c": "m",
  "\u041d": "h",
  "\u041e": "o",
  "\u0420": "p",
  "\u0421": "c",
  "\u0422": "t",
  "\u0425": "x",
  "\u0406": "i",
  "\u0408": "j",
  "\u0405": "s",
  // Greek
  "\u03b1": "a",
  "\u03bf": "o",
  "\u03c1": "p",
  "\u03b5": "e",
  "\u03b9": "i",
  "\u03ba": "k",
  "\u03bd": "v",
  "\u03c4": "t",
  "\u03c5": "u",
  "\u03c7": "x",
  "\u0391": "a",
  "\u0392": "b",
  "\u0395": "e",
  "\u0396": "z",
  "\u0397": "h",
  "\u0399": "i",
  "\u039a": "k",
  "\u039c": "m",
  "\u039d": "n",
  "\u039f": "o",
  "\u03a1": "p",
  "\u03a4": "t",
  "\u03a5": "y",
  "\u03a7": "x",
};

const SHAPES: Record<string, string> = {
  "-": "",
  _: "",
  ".": "",
  m: "rn",
  l: "i",
  "0": "o",
  "1": "i",
  "2": "z",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "8": "b",
};

const FAKE_TICKS = /[\u2713\u2714\u2611\u2705\u{1f5f9}\u{1f5f8}\u237b\u2717]/u;
const BIDI_CHARS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const JOINERS = new Set(["\u200c", "\u200d"]);
const INVISIBLE_FORMAT = /\p{Cf}/u;
const CONTROL = /\p{Cc}/u;
const BLANK_FILLERS = /[\u115f\u1160\u3164\uffa0]/u;

function isIndic(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return code >= 0x0900 && code <= 0x0d7f;
}

function hasDisallowedInvisible(name: string): boolean {
  const chars = Array.from(name);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (BIDI_CHARS.test(ch) || BLANK_FILLERS.test(ch)) return true;
    if (JOINERS.has(ch)) {
      const prevIndic = i > 0 && isIndic(chars[i - 1]);
      const nextIndic = i + 1 < chars.length && isIndic(chars[i + 1]);
      if (!prevIndic && !nextIndic) return true;
      continue;
    }
    if ((INVISIBLE_FORMAT.test(ch) || CONTROL.test(ch)) && !["\n", "\r", "\t"].includes(ch)) {
      return true;
    }
  }
  return false;
}

export function normalizeDisplayName(name: string): string {
  const nfd = name
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "");
  let cleaned = "";
  for (const ch of nfd) {
    if (
      BIDI_CHARS.test(ch) ||
      BLANK_FILLERS.test(ch) ||
      INVISIBLE_FORMAT.test(ch) ||
      CONTROL.test(ch)
    )
      continue;
    cleaned += HOMOGLYPHS[ch] ?? ch.toLowerCase();
  }
  cleaned = cleaned.replace(/[\s._-]+/g, "").replace(/[^\p{L}\p{N}]/gu, "");
  let result = "";
  for (const ch of cleaned) {
    result += SHAPES[ch] ?? ch;
  }
  return result;
}

export function isOfficialRole(role?: string): boolean {
  return role === "club" || role === "bhawan" || role === "department";
}

/** Return official handles and profile names excluding `pubkey`. */
export function protectedNamesFor(
  pubkey: string,
  handles: Handles,
  profiles: Record<string, Profile>,
  roles?: Roles,
  reserved?: readonly string[],
): string[] {
  const names: string[] = reserved ? [...reserved] : [];
  if (!roles) return names;
  for (const [key, role] of roles.entries()) {
    if (key === pubkey || !isOfficialRole(role)) continue;
    const handle = handles.get(key);
    if (handle) names.push(handle);
    const name = profiles[key]?.name;
    if (name) names.push(name);
  }
  return names;
}

/** Strip `profile.name` if it looks like an official account, has a fake tick, or uses bidi/invisible tricks. */
export function sanitizeProfile(
  pubkey: string,
  profile: Profile | undefined,
  handles: Handles,
  profiles: Record<string, Profile>,
  roles?: Roles,
  reserved?: readonly string[],
): Profile | undefined {
  if (!profile?.name) return profile;
  if (FAKE_TICKS.test(profile.name) || hasDisallowedInvisible(profile.name)) {
    return { ...profile, name: undefined };
  }
  const candidate = normalizeDisplayName(profile.name);
  if (!candidate) return profile;
  const protectedNames = protectedNamesFor(pubkey, handles, profiles, roles, reserved);
  if (
    protectedNames.some((p) => {
      const target = normalizeDisplayName(p);
      return target.length > 0 && candidate === target;
    })
  ) {
    return { ...profile, name: undefined };
  }
  return profile;
}
