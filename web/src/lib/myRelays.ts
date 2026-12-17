import { useCallback, useEffect, useState } from "react";
import { finalizeEvent, type Event } from "nostr-tools";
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

/**
 * Your relay list (NIP-65): the newest kind 10002 you published, with our relay always in
 * it. Until one is found it's just our relay.
 */
export function useMyRelays(pool: RelayPool, ourUrl: string, pubkey: string | null) {
  // Kept with whose list it is, so logging in as someone else never shows the old list.
  const [found, setFound] = useState<Event | null>(null);
  const event = found && found.pubkey === pubkey ? found : null;
  useEffect(() => {
    if (!pubkey) return;
    const sub = pool.subscribe(ourUrl, [{ kinds: [RELAY_LIST_KIND], authors: [pubkey] }], {
      onevent: (incoming) => {
        if (incoming.pubkey !== pubkey || incoming.kind !== RELAY_LIST_KIND) return;
        setFound((current) =>
          newer(current && current.pubkey === pubkey ? current : null, incoming),
        );
      },
    });
    return () => sub.close();
  }, [pool, ourUrl, pubkey]);

  const relays: RelayEntry[] = withOurRelay(event ? parseRelayList(event) : [], ourUrl);

  /** Sign and send a new relay list to our relay and every old and new write relay. */
  const save = useCallback(
    async (entries: RelayEntry[], secretKey: Uint8Array) => {
      const list = withOurRelay(entries, ourUrl);
      const signed = finalizeEvent(
        {
          kind: RELAY_LIST_KIND,
          created_at: Math.max(Math.floor(Date.now() / 1000), (event?.created_at ?? 0) + 1),
          tags: relayListTags(list),
          content: "",
        },
        secretKey,
      );
      const old = event ? writeRelays(parseRelayList(event)) : [];
      await publishToRelays(pool, [...new Set([...writeRelays(list), ...old])], signed);
      setFound((current) => newer(current?.pubkey === signed.pubkey ? current : null, signed));
    },
    [pool, ourUrl, event],
  );

  return { relays, event, save };
}
