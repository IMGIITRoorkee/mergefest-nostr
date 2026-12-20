// Relays you said yes to loading posts from, though they aren't in your own relay list.
// Connecting to a relay tells it your IP address and whose posts you're asking for, so the
// Following feed asks before using a relay you didn't pick. Kept per account, in this browser.

import { useCallback, useState } from "react";

const key = (pubkey: string) => `chaupal:allowed-relays:${pubkey}`;

function load(pubkey: string | null): string[] {
  if (!pubkey) return [];
  try {
    const saved = JSON.parse(localStorage.getItem(key(pubkey)) ?? "[]");
    return Array.isArray(saved) ? saved.filter((url) => typeof url === "string") : [];
  } catch {
    return [];
  }
}

export function useAllowedRelays(pubkey: string | null) {
  const [state, setState] = useState(() => ({ pubkey, urls: load(pubkey) }));
  // Logging in as someone else switches to their list.
  const urls = state.pubkey === pubkey ? state.urls : load(pubkey);

  const change = useCallback(
    (update: (urls: string[]) => string[]) => {
      if (!pubkey) return;
      setState((current) => {
        const next = update(current.pubkey === pubkey ? current.urls : load(pubkey));
        try {
          localStorage.setItem(key(pubkey), JSON.stringify(next));
        } catch {
          // Still allowed until the page is closed.
        }
        return { pubkey, urls: next };
      });
    },
    [pubkey],
  );

  const allow = useCallback(
    (url: string) => change((current) => (current.includes(url) ? current : [...current, url])),
    [change],
  );
  const forget = useCallback(
    (url: string) => change((current) => current.filter((other) => other !== url)),
    [change],
  );

  return { allowed: urls, allow, forget };
}
