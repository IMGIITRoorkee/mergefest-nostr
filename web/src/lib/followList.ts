// NIP-02: your follow list is a replaceable kind 3 event with a ["p", pubkey, relay, petname] tag per key.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { finalizeEvent, type Event } from "nostr-tools";
import { followsOf } from "../components/FollowingFeed";
import { nowSeconds } from "./clock";
import { publishToRelays } from "./myRelays";
import type { RelayPool } from "./pool";
import { newer } from "./relayList";
export const FOLLOW_LIST_KIND = 3;
const HEX_KEY = /^[0-9a-f]{64}$/;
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
const inMemoryQueues = new Map<string, Promise<unknown>>();
function withInMemoryLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = inMemoryQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const tracked = next.finally(() => {
    if (inMemoryQueues.get(key) === tracked) {
      inMemoryQueues.delete(key);
    }
  });
  tracked.catch(() => undefined);
  inMemoryQueues.set(key, tracked);
  return next;
}
/** Runs changes to one list in turn, across tabs too, so that none overwrites another. */
export function withListLock<T>(lockName: string, task: () => Promise<T>): Promise<T> {
  const navLocks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (navLocks && typeof navLocks.request === "function") {
    return navLocks.request(lockName, () => withInMemoryLock(lockName, task));
  }
  return withInMemoryLock(lockName, task);
}
export type FollowListFetchResult = {
  event: Event | null;
  responded: boolean;
};
export function fetchLatestFollowList(
  pool: RelayPool,
  urls: string[],
  pubkey: string,
  timeoutMs?: number,
): Promise<FollowListFetchResult> {
  return fetchLatestList(pool, urls, FOLLOW_LIST_KIND, pubkey, timeoutMs);
}
/** The newest replaceable event of `kind` by `pubkey` on any of these relays. */
export function fetchLatestList(
  pool: RelayPool,
  urls: string[],
  kind: number,
  pubkey: string,
  timeoutMs = 1500,
): Promise<FollowListFetchResult> {
  const uniqueUrls = [...new Set(urls)];
  if (uniqueUrls.length === 0) return Promise.resolve({ event: null, responded: false });
  return new Promise((resolve) => {
    let best: Event | null = null;
    let responded = false;
    let remaining = uniqueUrls.length;
    let done = false;
    const subs: Array<{ close: () => void }> = [];
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const sub of subs) sub.close();
      resolve({ event: best, responded });
    };
    const timer = setTimeout(finish, timeoutMs);
    const connectedUrls = new Set<string>();
    const settledUrls = new Set<string>();
    const settleUrl = (url: string) => {
      if (settledUrls.has(url)) return;
      settledUrls.add(url);
      remaining -= 1;
      if (remaining <= 0) finish();
    };
    for (const url of uniqueUrls) {
      void pool
        .connect(url)
        .then(() => {
          connectedUrls.add(url);
        })
        .catch(() => {
          settleUrl(url);
        });
      const sub = pool.subscribe(url, [{ kinds: [kind], authors: [pubkey] }], {
        onevent: (incoming) => {
          if (incoming.kind === kind && incoming.pubkey === pubkey) {
            responded = true;
            best = newer(best, incoming);
          }
        },
        oneose: () => {
          if (connectedUrls.has(url)) {
            responded = true;
          }
          settleUrl(url);
        },
      });
      subs.push(sub);
    }
  });
}
export function publishFollowUpdate(options: {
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
  return withListLock(cacheKey(pubkey), async () => {
    const stored = cachedFollowList(pubkey);
    const latestCached = stored ? newer(localEvent, stored) : localEvent;
    const remote = await fetchLatestFollowList(pool, readUrls, pubkey);
    if (!remote.responded && !latestCached) {
      throw new Error("Could not reach any relay to load your follow list. Try again.");
    }
    const baseEvent = remote.event ? newer(latestCached, remote.event) : latestCached;
    const nextTags = mergeFollowTags(baseEvent, targetPubkey, follow);
    const signed = finalizeEvent(
      {
        kind: FOLLOW_LIST_KIND,
        created_at: Math.max(nowSeconds(), (baseEvent?.created_at ?? 0) + 1),
        tags: nextTags,
        content: baseEvent?.content ?? "",
      },
      secretKey,
    );
    await publishToRelays(pool, [...new Set(writeUrls)], signed);
    cacheFollowList(signed);
    return signed;
  });
}
export function useFollowList(
  pool: RelayPool,
  ourUrl: string,
  readRelays: string[],
  writeRelays: string[],
  pubkey: string | null,
) {
  const [found, setFound] = useState<Event | null>(() => cachedFollowList(pubkey));
  const [eoseForPubkey, setEoseForPubkey] = useState<string | null>(null);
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
    let remaining = lookIn.length;
    const subs = lookIn.map((url) =>
      pool.subscribe(url, [{ kinds: [FOLLOW_LIST_KIND], authors: [pubkey] }], {
        onevent: keep,
        oneose: () => {
          remaining -= 1;
          if (remaining <= 0) setEoseForPubkey(pubkey);
        },
      }),
    );
    return () => subs.forEach((sub) => sub.close());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pool, pubkey, lookInKey, keep]);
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
  const loaded = !pubkey || Boolean(event) || eoseForPubkey === pubkey;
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
  return { event, loaded, follows, setFollow };
}
