import { useCallback, useSyncExternalStore } from "react";
import type { Relay } from "nostr-tools";
import type { Handles } from "./handles";
import { useShownProfiles } from "./misleadingNames";
import { parseProfile, type Profile } from "./posts";

type Profiles = Record<string, Profile>;
type Directory = {
  profiles: Profiles;
  authors: Set<string>;
  listeners: Set<() => void>;
  pending: string[][];
  active: Set<() => void>;
};

const directories = new WeakMap<Relay, Directory>();

function drain(relay: Relay, shared: Directory) {
  while (shared.listeners.size && shared.active.size < 2 && shared.pending.length) {
    const authors = shared.pending.shift()!;
    let done = false;
    const cancel = () => {
      if (done) return;
      done = true;
      shared.active.delete(cancel);
      sub.close();
    };
    const finish = () => {
      if (done) return;
      cancel();
      drain(relay, shared);
    };
    shared.active.add(cancel);
    const sub = relay.subscribe([{ kinds: [0], authors, limit: 100 }], {
      onevent(event) {
        if (done || !shared.listeners.size) return;
        const profile = parseProfile(event);
        if (!profile || (shared.profiles[event.pubkey]?.createdAt ?? -1) >= profile.createdAt)
          return;
        shared.profiles = { ...shared.profiles, [event.pubkey]: profile };
        shared.listeners.forEach((listener) => listener());
      },
      oneose: finish,
      onclose() {
        if (done) return;
        authors.forEach((key) => shared.authors.delete(key));
        finish();
      },
    });
  }
}

export function useMemberProfiles(relay: Relay, handles?: Handles): Profiles {
  let directory = directories.get(relay);
  if (!directory) {
    directory = {
      profiles: {},
      authors: new Set(),
      listeners: new Set(),
      pending: [],
      active: new Set(),
    };
    directories.set(relay, directory);
  }
  const shared = directory;
  const subscribe = useCallback(
    (notify: () => void) => {
      shared.listeners.add(notify);
      const missing = [...(handles?.keys() ?? [])].filter((key) => !shared.authors.has(key));
      // Kind 0 is replaceable, so 100 authors fit below the relay's event and byte limits.
      for (let start = 0; start < missing.length; start += 100) {
        const authors = missing.slice(start, start + 100);
        authors.forEach((key) => shared.authors.add(key));
        shared.pending.push(authors);
      }
      drain(relay, shared);
      return () => {
        shared.listeners.delete(notify);
        if (shared.listeners.size) return;
        shared.pending = [];
        shared.active.forEach((cancel) => cancel());
        shared.authors.clear();
      };
    },
    [relay, handles, shared],
  );
  return useShownProfiles(useSyncExternalStore(subscribe, () => shared.profiles));
}
