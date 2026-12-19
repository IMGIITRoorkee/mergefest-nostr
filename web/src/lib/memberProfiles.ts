import { useCallback, useSyncExternalStore } from "react";
import type { Relay } from "nostr-tools";
import type { Handles } from "./handles";
import { parseProfile, type Profile } from "./posts";

type Profiles = Record<string, Profile>;
type Directory = {
  profiles: Profiles;
  authors: Set<string>;
  listeners: Set<() => void>;
  subscriptions: Array<{ close: () => void }>;
};

const directories = new WeakMap<Relay, Directory>();

export function useMemberProfiles(relay: Relay, handles?: Handles): Profiles {
  let directory = directories.get(relay);
  if (!directory) {
    directory = { profiles: {}, authors: new Set(), listeners: new Set(), subscriptions: [] };
    directories.set(relay, directory);
  }
  const shared = directory;
  const subscribe = useCallback(
    (notify: () => void) => {
      shared.listeners.add(notify);
      const missing = [...(handles?.keys() ?? [])].filter((key) => !shared.authors.has(key));
      // Kind 0 is replaceable: at most one stored profile per author. Each batch fits
      // below both this relay's 500-event cap and its 64 KB request limit.
      for (let start = 0; start < missing.length; start += 100) {
        const authors = missing.slice(start, start + 100);
        authors.forEach((key) => shared.authors.add(key));
        shared.subscriptions.push(
          relay.subscribe([{ kinds: [0], authors, limit: 100 }], {
            onevent(event) {
              if (!shared.listeners.size) return;
              const profile = parseProfile(event);
              if (!profile || (shared.profiles[event.pubkey]?.createdAt ?? -1) >= profile.createdAt)
                return;
              shared.profiles = { ...shared.profiles, [event.pubkey]: profile };
              shared.listeners.forEach((listener) => listener());
            },
          }),
        );
      }
      return () => {
        shared.listeners.delete(notify);
        if (shared.listeners.size) return;
        shared.subscriptions.forEach((sub) => sub.close());
        shared.subscriptions = [];
        shared.authors.clear();
      };
    },
    [relay, handles, shared],
  );
  return useSyncExternalStore(subscribe, () => shared.profiles);
}
