// NIP-51: your mute list is a replaceable kind 10000 event with a ["p", pubkey] tag for each
// person and a ["word", lowercase text] tag for each word.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { finalizeEvent, type Event } from "nostr-tools";
import { fetchLatestList, withListLock } from "./followList";
import { cleanWord, createMutes, NOTHING_MUTED, type Mutes } from "./mutes";
import { publishToRelays } from "./myRelays";
import type { RelayPool } from "./pool";
import { newer } from "./relayList";

export const MUTE_LIST_KIND = 10000;
const HEX_KEY = /^[0-9a-f]{64}$/;

export type MuteChange = { type: "p" | "word"; value: string; mute: boolean };

/** Whether `tag` is the one for this person or word. Another app may have saved "Quiz". */
function isFor(tag: string[], type: MuteChange["type"], value: string): boolean {
  if (tag[0] !== type || typeof tag[1] !== "string") return false;
  return (type === "word" ? cleanWord(tag[1]) : tag[1]) === value;
}

/** The people and words in a mute list, each once, without its owner. */
export function parseMuteList(event: Event | null): { people: string[]; words: string[] } {
  const people = new Set<string>();
  const words = new Set<string>();
  for (const [name, value] of event?.tags ?? []) {
    if (typeof value !== "string") continue;
    if (name === "p" && HEX_KEY.test(value) && value !== event?.pubkey) people.add(value);
    if (name === "word" && cleanWord(value)) words.add(cleanWord(value));
  }
  return { people: [...people], words: [...words] };
}

/** The list's tags after a change. Every other tag stays as it is, where it is. */
export function changeMuteTags(base: Event | null, change: MuteChange, me: string): string[][] {
  const { type, mute } = change;
  const value = type === "word" ? cleanWord(change.value) : change.value;
  if (mute && type === "p" && value === me) throw new Error("You can't mute yourself.");
  if (mute && (type === "p" ? !HEX_KEY.test(value) : !value))
    throw new Error(type === "p" ? "That isn't a public key." : "Type a word to mute.");

  const tags = (base?.tags ?? []).map((tag) => [...tag]);
  if (!mute) return tags.filter((tag) => !isFor(tag, type, value));
  return tags.some((tag) => isFor(tag, type, value)) ? tags : [...tags, [type, value]];
}

const cacheKey = (pubkey: string) => `chaupal:mute-list:${pubkey}`;

function readList(json: string | null, pubkey: string): Event | null {
  try {
    const event = JSON.parse(json ?? "null");
    return event?.pubkey === pubkey && event.kind === MUTE_LIST_KIND && Array.isArray(event.tags)
      ? event
      : null;
  } catch {
    return null;
  }
}

function cachedMuteList(pubkey: string | null): Event | null {
  if (!pubkey) return null;
  try {
    return readList(localStorage.getItem(cacheKey(pubkey)), pubkey);
  } catch {
    return null;
  }
}

function cacheMuteList(event: Event) {
  try {
    localStorage.setItem(cacheKey(event.pubkey), JSON.stringify(event));
  } catch {
    // Storage can be unavailable in private browsing; in-memory state still works.
  }
}

/**
 * Publishes your list with one change made to the newest version we can find, so that a change
 * from another tab or app isn't lost.
 */
export function publishMuteChange(options: {
  pool: RelayPool;
  readUrls: string[];
  writeUrls: string[];
  pubkey: string;
  secretKey: Uint8Array;
  localEvent: Event | null;
  change: MuteChange;
}): Promise<Event> {
  const { pool, readUrls, writeUrls, pubkey, secretKey, localEvent, change } = options;
  return withListLock(cacheKey(pubkey), async () => {
    const stored = cachedMuteList(pubkey);
    const latestLocal = stored ? newer(localEvent, stored) : localEvent;
    const remote = await fetchLatestList(pool, readUrls, MUTE_LIST_KIND, pubkey);
    // Publishing now could replace a list we haven't seen.
    if (!remote.responded && !latestLocal) {
      throw new Error("Could not reach any relay to load your mute list. Try again.");
    }
    const base = remote.event ? newer(latestLocal, remote.event) : latestLocal;
    const signed = finalizeEvent(
      {
        kind: MUTE_LIST_KIND,
        created_at: Math.max(Math.floor(Date.now() / 1000), (base?.created_at ?? 0) + 1),
        tags: changeMuteTags(base, change, pubkey),
        // Other apps keep their private mutes here, encrypted.
        content: base?.content ?? "",
      },
      secretKey,
    );
    await publishToRelays(pool, [...new Set(writeUrls)], signed);
    cacheMuteList(signed);
    return signed;
  });
}

export function useMuteList(
  pool: RelayPool,
  ourUrl: string,
  readRelays: string[],
  writeRelays: string[],
  pubkey: string | null,
) {
  const [found, setFound] = useState<Event | null>(() => cachedMuteList(pubkey));
  const [eoseForPubkey, setEoseForPubkey] = useState<string | null>(null);
  const cached = useMemo(() => cachedMuteList(pubkey), [pubkey]);
  const event = found && found.pubkey === pubkey ? found : cached;
  const eventRef = useRef(event);
  useEffect(() => {
    eventRef.current = event;
  }, [event]);

  const keep = useCallback(
    (incoming: Event) => {
      if (!pubkey || incoming.pubkey !== pubkey || incoming.kind !== MUTE_LIST_KIND) return;
      setFound((current) => {
        const kept = newer(current?.pubkey === pubkey ? current : cachedMuteList(pubkey), incoming);
        cacheMuteList(kept);
        return kept;
      });
    },
    [pubkey],
  );

  const lookInKey = [...new Set([ourUrl, ...readRelays])].join(" ");
  const writeKey = [...new Set([ourUrl, ...writeRelays])].join(" ");
  useEffect(() => {
    if (!pubkey) return;
    const urls = lookInKey.split(" ");
    let remaining = urls.length;
    const subs = urls.map((url) =>
      pool.subscribe(url, [{ kinds: [MUTE_LIST_KIND], authors: [pubkey] }], {
        onevent: keep,
        oneose: () => {
          remaining -= 1;
          if (remaining <= 0) setEoseForPubkey(pubkey);
        },
      }),
    );
    return () => subs.forEach((sub) => sub.close());
  }, [pool, pubkey, lookInKey, keep]);

  // A change made in another tab.
  useEffect(() => {
    if (!pubkey) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== cacheKey(pubkey)) return;
      const list = readList(e.newValue, pubkey);
      if (list) keep(list);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [pubkey, keep]);

  const mutes: Mutes = useMemo(() => {
    if (!event) return NOTHING_MUTED;
    const { people, words } = parseMuteList(event);
    return createMutes(people, words, event.pubkey);
  }, [event]);

  const changeMute = useCallback(
    async (change: MuteChange, secretKey: Uint8Array) => {
      if (!pubkey) return;
      const signed = await publishMuteChange({
        pool,
        readUrls: lookInKey.split(" "),
        writeUrls: writeKey.split(" "),
        pubkey,
        secretKey,
        localEvent: eventRef.current?.pubkey === pubkey ? eventRef.current : null,
        change,
      });
      keep(signed);
    },
    [pool, pubkey, lookInKey, writeKey, keep],
  );

  const loaded = !pubkey || Boolean(event) || eoseForPubkey === pubkey;
  return { mutes, loaded, changeMute };
}
