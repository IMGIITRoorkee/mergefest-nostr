import { useCallback, useEffect, useRef, useState } from "react";
import { finalizeEvent, type Event } from "nostr-tools";
import { nowSeconds } from "./clock";
import type { RelayPool } from "./pool";
import { recordResult } from "./postStatus";
import {
  RELAY_LIST_KIND,
  newer,
  parseRelayList,
  relayListTags,
  withOurRelay,
  writeRelays,
  type RelayEntry,
} from "./relayList";

/**
 * Send `event` to all of `urls`, remembering what each relay said. Resolves as soon as one
 * relay accepts it, so a slow relay never holds up posting; the others keep reporting in
 * the background. Rejects only if every relay fails.
 */
export function publishToRelays(pool: RelayPool, urls: string[], event: Event): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false;
    pool
      .publish(urls, event, (url, result) => {
        recordResult(event.id, url, result);
        if (!done && result.status === "accepted") {
          done = true;
          resolve();
        }
      })
      .then((results) => {
        if (done) return;
        const reasons = Object.entries(results).map(([url, result]) => {
          const why = result.message ?? (result.status === "timeout" ? "no answer" : "offline");
          return `${url}: ${why}`;
        });
        reject(new Error(`No relay took the post. ${reasons.join("; ")}`));
      });
  });
}

const cacheKey = (pubkey: string) => `chaupal:relay-list:${pubkey}`;

/** The newest relay list this browser has seen for `pubkey`, signed, as it was published. */
function cachedList(pubkey: string | null): Event | null {
  if (!pubkey) return null;
  try {
    const event = JSON.parse(localStorage.getItem(cacheKey(pubkey)) ?? "null");
    return event?.pubkey === pubkey && event.kind === RELAY_LIST_KIND ? event : null;
  } catch {
    return null;
  }
}

function cacheList(event: Event) {
  try {
    localStorage.setItem(cacheKey(event.pubkey), JSON.stringify(event));
  } catch {
    // Without storage we still have it until the page is closed.
  }
}

/**
 * Your relay list (NIP-65): the newest kind 10002 you published, with our relay always in
 * it. Until one is found it's just our relay.
 *
 * It's looked for on our relay and on the write relays of the last list this browser saw,
 * and the newest wins. So a list saved while our relay was down, which only reached relay B,
 * still shows after a reload, and is sent to our relay again once it's back (`resend`).
 */
export function useMyRelays(pool: RelayPool, ourUrl: string, pubkey: string | null) {
  // Kept with whose list it is, so logging in as someone else never shows the old list.
  const [found, setFound] = useState<Event | null>(() => cachedList(pubkey));
  const event = found && found.pubkey === pubkey ? found : cachedList(pubkey);
  const eventRef = useRef(event);
  useEffect(() => {
    eventRef.current = event;
  }, [event]);

  const keep = useCallback(
    (incoming: Event) => {
      if (incoming.pubkey !== pubkey || incoming.kind !== RELAY_LIST_KIND) return;
      setFound((current) => {
        const kept = newer(current?.pubkey === pubkey ? current : cachedList(pubkey), incoming);
        cacheList(kept);
        return kept;
      });
    },
    [pubkey],
  );

  // Where to look: our relay plus the write relays of the list we know about.
  const known = event ? writeRelays(parseRelayList(event)) : [];
  const lookInKey = [...new Set([ourUrl, ...known])].sort().join(" ");
  useEffect(() => {
    if (!pubkey) return;
    const subs = lookInKey
      .split(" ")
      .map((url) =>
        pool.subscribe(url, [{ kinds: [RELAY_LIST_KIND], authors: [pubkey] }], { onevent: keep }),
      );
    return () => subs.forEach((sub) => sub.close());
  }, [pool, pubkey, lookInKey, keep]);

  /** Send the newest list to our relay again, e.g. after it was down when the list was saved. */
  const resend = useCallback(() => {
    const newest = eventRef.current;
    if (newest) pool.publish([ourUrl], newest).catch(() => {});
  }, [pool, ourUrl]);

  const relays: RelayEntry[] = withOurRelay(event ? parseRelayList(event) : [], ourUrl);

  /** Sign and send a new relay list to our relay and every old and new write relay. */
  const save = useCallback(
    async (entries: RelayEntry[], secretKey: Uint8Array) => {
      const list = withOurRelay(entries, ourUrl);
      const signed = finalizeEvent(
        {
          kind: RELAY_LIST_KIND,
          created_at: Math.max(nowSeconds(), (event?.created_at ?? 0) + 1),
          tags: relayListTags(list),
          content: "",
        },
        secretKey,
      );
      const old = event ? writeRelays(parseRelayList(event)) : [];
      await publishToRelays(pool, [...new Set([...writeRelays(list), ...old])], signed);
      keep(signed);
    },
    [pool, ourUrl, event, keep],
  );

  return { relays, event, save, resend };
}
