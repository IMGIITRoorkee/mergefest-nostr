import type { MemberRole } from "./handles";

// A phone checking a printed notice may have no network, so it needs a copy of who's who
// from the last time it was online. Each successful fetch of nostr.json or /api/members is
// saved here with the time it was fetched.

const HANDLES_KEY = "chaupal:saved-handles";
const ROLES_KEY = "chaupal:saved-roles";

export type SavedList<T> = { fetchedAt: number; byKey: Record<string, T> };

function save<T>(key: string, byKey: Map<string, T>, now: number): void {
  try {
    const value: SavedList<T> = { fetchedAt: now, byKey: Object.fromEntries(byKey) };
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked (private mode). The check just has no saved list then.
  }
}

function load<T>(key: string, isValue: (value: unknown) => value is T): SavedList<T> | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const { fetchedAt, byKey } = parsed as Record<string, unknown>;
    if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt)) return null;
    if (!byKey || typeof byKey !== "object" || Array.isArray(byKey)) return null;
    const clean: Record<string, T> = {};
    for (const [pubkey, value] of Object.entries(byKey)) {
      if (isValue(value)) clean[pubkey] = value;
    }
    return { fetchedAt, byKey: clean };
  } catch {
    return null;
  }
}

const isString = (value: unknown): value is string => typeof value === "string";
const isRole = (value: unknown): value is MemberRole =>
  value === "student" || value === "club" || value === "bhawan" || value === "department";

export function saveHandles(handles: Map<string, string>, now = Date.now()): void {
  save(HANDLES_KEY, handles, now);
}

export function saveRoles(roles: Map<string, MemberRole>, now = Date.now()): void {
  save(ROLES_KEY, roles, now);
}

/** Public key -> handle, as last fetched. This decides who is a member. */
export function loadSavedHandles(): SavedList<string> | null {
  return load(HANDLES_KEY, isString);
}

/** Public key -> role, as last fetched. Only used to label the signer. */
export function loadSavedRoles(): SavedList<MemberRole> | null {
  return load(ROLES_KEY, isRole);
}
