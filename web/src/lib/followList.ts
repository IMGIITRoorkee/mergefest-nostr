// NIP-02: your follow list is a replaceable kind 3 event with a ["p", pubkey, relay, petname] tag per key.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { finalizeEvent, type Event } from "nostr-tools";
import { publishToRelays } from "./myRelays";
import type { RelayPool } from "./pool";
import { newer } from "./relayList";

export const FOLLOW_LIST_KIND = 3;

const HEX_KEY = /^[0-9a-f]{64}$/;

/** Valid 64-hex public keys in a NIP-02 follow list (kind 3), preserving chronological order without duplicates. */
export function followsOf(event: Event | null | undefined): string[] {
  if (!event) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const tag of event.tags) {
    if (tag[0] !== "p") continue;
    const key = tag[1];
    if (!key || !HEX_KEY.test(key) || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

/** Build NIP-02 ["p", pubkey] tags from a list of keys, dropping duplicates and invalid entries. */
export function followListTags(pubkeys: readonly string[]): string[][] {
  const seen = new Set<string>();
  const tags: string[][] = [];
  for (const raw of pubkeys) {
    const key = raw.trim().toLowerCase();
    if (!HEX_KEY.test(key) || seen.has(key)) continue;
    seen.add(key);
    tags.push(["p", key]);
  }
  return tags;
}

/** Add or remove `targetPubkey` on `baseKeys` in chronological order without losing existing follows. */
export function mergeFollowList(
  baseKeys: readonly string[],
  targetPubkey: string,
  follow: boolean,
): string[] {
  const target = targetPubkey.trim().toLowerCase();
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of baseKeys) {
    const key = raw.trim().toLowerCase();
    if (!HEX_KEY.test(key) || seen.has(key)) continue;
    seen.add(key);
    unique.push(key);
  }
  if (!HEX_KEY.test(target)) return unique;
  if (follow) {
    return seen.has(target) ? unique : [...unique, target];
  }
  return unique.filter((k) => k !== target);
}

/**
 * Build updated kind 3 tags from `baseEvent`, preserving existing NIP-02 relay/petname fields
 * on untouched entries and appending new follows at the end in chronological order.
 */
export function mergeFollowTags(
  baseEvent: Event | null | undefined,
  targetPubkey: string,
  follow: boolean,
): string[][] {
  const target = targetPubkey.trim().toLowerCase();
  const existingTags: string[][] = [];
  const seen = new Set<string>();

  for (const tag of baseEvent?.tags ?? []) {
    if (tag[0] !== "p") {
      existingTags.push([...tag]);
      continue;
    }
    const key = tag[1];
    if (!key || !HEX_KEY.test(key) || seen.has(key)) continue;
    seen.add(key);
    if (!follow && key === target) continue;
    existingTags.push([...tag]);
  }

  if (follow && HEX_KEY.test(target) && !seen.has(target)) {
    existingTags.push(["p", target]);
  }
  return existingTags;
}

const cacheKey = (pubkey: string) => `chaupal:follow-list:${pubkey}`;

function cachedFollowList(pubkey: string | null): Event | null {
  if (!pubkey) return null;
  try {
    const event = JSON.parse(localStorage.getItem(cacheKey(pubkey)) ?? "null");
    return event?.pubkey === pubkey && event.kind === FOLLOW_LIST_KIND ? event : null;
  } catch {
    return null;
  }
}

function cacheFollowList(event: Event) {
  try {
    localStorage.setItem(cacheKey(event.pubkey), JSON.stringify(event));
  } catch {
    // Storage can be unavailable in private browsing; in-memory state still works.
  }
}

/**
 * Query `urls` for the newest kind 3 event authored by `pubkey`, waiting until every relay
 * sends EOSE or `timeoutMs` elapses so concurrent tabs merge onto the latest list.
 */
export function fetchLatestFollowList(
  pool: RelayPool,
  urls: string[],
  pubkey: string,
  timeoutMs = 1500,
): Promise<Event | null> {
  const uniqueUrls = [...new Set(urls)];
  if (uniqueUrls.length === 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    let best: Event | null = null;
    let remaining = uniqueUrls.length;
    let done = false;
    const subs: Array<{ close: () => void }> = [];

    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const sub of subs) sub.close();
      resolve(best);
    };

    const timer = setTimeout(finish, timeoutMs);

    for (const url of uniqueUrls) {
      const sub = pool.subscribe(url, [{ kinds: [FOLLOW_LIST_KIND], authors: [pubkey] }], {
        onevent: (incoming) => {
          if (incoming.kind === FOLLOW_LIST_KIND && incoming.pubkey === pubkey) {
            best = newer(best, incoming);
          }
        },
        oneose: () => {
          remaining -= 1;
          if (remaining <= 0) finish();
        },
      });
      subs.push(sub);
    }
  });
}

/**
 * Fetch the newest kind 3 list from `readUrls`, merge `targetPubkey` (`follow` = true/false),
 * sign a replacement kind 3 event, and publish it to `writeUrls`.
 */
export async function publishFollowUpdate(options: {
  pool: RelayPool;
  readUrls: string[];
  writeUrls: string[];
  pubkey: string;
  secretKey: Uint8Array;
  localEvent: Event | null;
  targetPubkey: string;
  follow: boolean;
}): Promise<Event> {
  const { pool, readUrls, writeUrls, pubkey, secretKey, localEvent, targetPubkey, follow } =
    options;
  const remoteLatest = await fetchLatestFollowList(pool, readUrls, pubkey);
  const baseEvent = remoteLatest ? newer(localEvent, remoteLatest) : localEvent;
  const nextTags = mergeFollowTags(baseEvent, targetPubkey, follow);
  const signed = finalizeEvent(
    {
      kind: FOLLOW_LIST_KIND,
      created_at: Math.max(Math.floor(Date.now() / 1000), (baseEvent?.created_at ?? 0) + 1),
      tags: nextTags,
      content: baseEvent?.content ?? "",
    },
    secretKey,
  );
  await publishToRelays(pool, [...new Set(writeUrls)], signed);
  return signed;
}

/**
 * Live NIP-02 follow list for `pubkey`: subscribes across our relay and read relays, syncs across
 * tabs via relay updates + localStorage, and merges before publishing so concurrent tabs never
 * overwrite each other's follows.
 */
export function useFollowList(
  pool: RelayPool,
  ourUrl: string,
  readRelays: string[],
  writeRelays: string[],
  pubkey: string | null,
) {
  const [found, setFound] = useState<Event | null>(() => cachedFollowList(pubkey));
  const event = found && found.pubkey === pubkey ? found : cachedFollowList(pubkey);
  const eventRef = useRef(event);
  useEffect(() => {
    eventRef.current = event;
  }, [event]);

  const keep = useCallback(
    (incoming: Event) => {
      if (!pubkey || incoming.pubkey !== pubkey || incoming.kind !== FOLLOW_LIST_KIND) return;
      setFound((current) => {
        const baseline = current?.pubkey === pubkey ? current : cachedFollowList(pubkey);
        const kept = newer(baseline, incoming);
        cacheFollowList(kept);
        return kept;
      });
    },
    [pubkey],
  );

  const lookIn = useMemo(() => [...new Set([ourUrl, ...readRelays])], [ourUrl, readRelays]);
  const lookInKey = lookIn.join(" ");
  const writeTargets = useMemo(() => [...new Set([ourUrl, ...writeRelays])], [ourUrl, writeRelays]);

  useEffect(() => {
    if (!pubkey) return;
    const subs = lookIn.map((url) =>
      pool.subscribe(url, [{ kinds: [FOLLOW_LIST_KIND], authors: [pubkey] }], { onevent: keep }),
    );
    return () => subs.forEach((sub) => sub.close());
    // lookInKey stands for lookIn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pool, pubkey, lookInKey, keep]);

  // Sync immediately across tabs on the same browser when localStorage updates.
  useEffect(() => {
    if (!pubkey) return;
    const key = cacheKey(pubkey);
    const onStorage = (e: StorageEvent) => {
      if (e.key !== key || !e.newValue) return;
      try {
        const parsed = JSON.parse(e.newValue);
        if (parsed?.pubkey === pubkey && parsed.kind === FOLLOW_LIST_KIND) {
          keep(parsed);
        }
      } catch {
        // Ignore malformed storage entries.
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [pubkey, keep]);

  const follows = useMemo(() => followsOf(event), [event]);

  const setFollow = useCallback(
    async (targetPubkey: string, follow: boolean, secretKey: Uint8Array) => {
      if (!pubkey) return;
      const latestLocal =
        eventRef.current?.pubkey === pubkey ? eventRef.current : cachedFollowList(pubkey);
      const signed = await publishFollowUpdate({
        pool,
        readUrls: lookIn,
        writeUrls: writeTargets,
        pubkey,
        secretKey,
        localEvent: latestLocal,
        targetPubkey,
        follow,
      });
      keep(signed);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pool, pubkey, lookInKey, writeTargets, keep],
  );

  return { event, follows, setFollow };
}
