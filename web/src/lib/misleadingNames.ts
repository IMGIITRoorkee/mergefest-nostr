import { useMemo, useSyncExternalStore } from "react";
import type { Profile } from "./posts";

// A profile's name is free text, and the relay refuses one that passes for a club's,
// a bhawan's or a department's. A profile can be older than that rule, or older than the
// club, so /api/members also says whose saved name is misleading. Those are shown by handle.

let misleading: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

/** Replace the list with the one the relay just sent. */
export function setMisleadingNames(pubkeys: Iterable<string>): void {
  const next = new Set(pubkeys);
  if (next.size === misleading.size && [...next].every((key) => misleading.has(key))) return;
  misleading = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The same profiles, without the name of anyone whose name is misleading. */
export function withoutMisleadingNames(
  profiles: Record<string, Profile>,
  hidden: ReadonlySet<string>,
): Record<string, Profile> {
  if (!Object.keys(profiles).some((pubkey) => hidden.has(pubkey) && profiles[pubkey].name)) {
    return profiles;
  }
  return Object.fromEntries(
    Object.entries(profiles).map(([pubkey, profile]) => [
      pubkey,
      hidden.has(pubkey) ? { ...profile, name: undefined } : profile,
    ]),
  );
}

/** Profiles as they should be shown: a misleading name is left out, so the handle shows. */
export function useShownProfiles(profiles: Record<string, Profile>): Record<string, Profile> {
  const hidden = useSyncExternalStore(subscribe, () => misleading);
  return useMemo(() => withoutMisleadingNames(profiles, hidden), [profiles, hidden]);
}
