// The outbox model (NIP-65): read each person you follow from the relays they write to.

import { useEffect, useMemo, useState } from "react";
import type { Event } from "nostr-tools";
import { NOTICE_KIND, upsertFeedItem } from "./events";
import { useShownProfiles } from "./misleadingNames";
import type { RelayPool } from "./pool";
import { parseProfile, type Profile } from "./posts";
import { RELAY_LIST_KIND, newer, parseRelayList, planOutbox, writeRelays } from "./relayList";

export type OutboxOptions = {
  pool: RelayPool;
  ourUrl: string;
  /** Where to look for relay lists: our relay and your read relays. */
  lookIn: string[];
  /**
   * Relays we may connect to without asking: yours and the ones you allowed. Our relay is
   * always one. People who only write elsewhere are read from our relay meanwhile.
   */
  trusted: string[];
};

export type Outbox = {
  /** Posts, newest first, each once however many relays sent it. */
  items: Event[];
  profiles: Record<string, Profile>;
  /** Event id -> the relays it came from. */
  seenOn: Record<string, string[]>;
  /** True once every relay asked has answered (or given up). */
  loaded: boolean;
  /** Relays people you follow write to that you haven't allowed -> those people. */
  untrusted: Map<string, string[]>;
};

/** Posts by `follows`, from their own write relays. */
export function useOutboxFeed(follows: string[], options: OutboxOptions): Outbox {
  const { pool, ourUrl, lookIn, trusted } = options;
  const followsKey = follows.join(",");
  const lookInKey = lookIn.join(" ");
  const trustedKey = [...trusted].sort().join(" ");

  // 1. Each person's newest relay list.
  const [lists, setLists] = useState<Record<string, Event>>({});
  // The follow list these relay lists were loaded for, so a change starts loading again.
  const [listsLoadedFor, setListsLoadedFor] = useState<string | null>(null);
  const listsLoaded = listsLoadedFor === followsKey;
  useEffect(() => {
    if (follows.length === 0) return;
    let waiting = lookIn.length;
    const subs = lookIn.map((url) =>
      pool.subscribe(url, [{ kinds: [RELAY_LIST_KIND], authors: follows }], {
        onevent: (event) => {
          if (event.kind !== RELAY_LIST_KIND || !follows.includes(event.pubkey)) return;
          setLists((current) => {
            const kept = newer(current[event.pubkey], event);
            return kept === current[event.pubkey] ? current : { ...current, [event.pubkey]: kept };
          });
        },
        oneose: () => {
          waiting -= 1;
          if (waiting === 0) setListsLoadedFor(followsKey);
        },
      }),
    );
    return () => subs.forEach((sub) => sub.close());
    // The keys stand for the arrays.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pool, followsKey, lookInKey]);

  // 2. Which relay to ask for whom, only among trusted relays.
  const { plan, untrusted } = useMemo(() => {
    const allowed = new Set([ourUrl, ...trusted]);
    const untrusted = new Map<string, string[]>();
    if (!listsLoaded) return { plan: new Map<string, string[]>(), untrusted };
    const needs = follows.map((pubkey) => {
      const relays = lists[pubkey] ? writeRelays(parseRelayList(lists[pubkey])) : [];
      for (const url of relays) {
        if (allowed.has(url)) continue;
        untrusted.set(url, [...(untrusted.get(url) ?? []), pubkey]);
      }
      return { pubkey, writeRelays: relays.filter((url) => allowed.has(url)) };
    });
    return { plan: planOutbox(needs, ourUrl), untrusted };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followsKey, lists, listsLoaded, ourUrl, trustedKey]);
  const planKey = JSON.stringify([...plan]);

  // 3. Their posts and profiles: one subscription per relay, never one per person.
  const [items, setItems] = useState<Event[]>([]);
  const [seenOn, setSeenOn] = useState<Record<string, string[]>>({});
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const shownProfiles = useShownProfiles(profiles);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  useEffect(() => {
    if (plan.size === 0) return;
    const subs = [...plan].map(([url, authors]) =>
      pool.subscribe(
        url,
        [
          { kinds: [1, NOTICE_KIND], authors, limit: 200 },
          { kinds: [0], authors },
        ],
        {
          onevent: (event) => {
            // A relay may send things we didn't ask it for; keep only what we did.
            if (!authors.includes(event.pubkey)) return;
            if (event.kind === 0) {
              const profile = parseProfile(event);
              if (!profile) return;
              setProfiles((current) => {
                const old = current[event.pubkey];
                if (old && old.createdAt >= profile.createdAt) return current;
                return { ...current, [event.pubkey]: profile };
              });
              return;
            }
            if (event.kind !== 1 && event.kind !== NOTICE_KIND) return;
            setItems((current) => upsertFeedItem(current, event));
            setSeenOn((current) => {
              const old = current[event.id] ?? [];
              return old.includes(url) ? current : { ...current, [event.id]: [...old, url] };
            });
          },
          // The first relay to answer is enough to show something; the rest drop in.
          oneose: () => setLoadedFor(planKey),
        },
      ),
    );
    return () => subs.forEach((sub) => sub.close());
    // planKey stands for plan.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pool, planKey]);

  // Unfollowing someone hides their posts at once.
  const shown = useMemo(
    () => items.filter((event) => follows.includes(event.pubkey)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, followsKey],
  );

  return {
    items: shown,
    profiles: shownProfiles,
    seenOn,
    loaded: follows.length === 0 || loadedFor === planKey,
    untrusted,
  };
}
