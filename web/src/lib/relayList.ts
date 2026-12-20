// NIP-65: each person publishes a relay list (kind 10002) saying which relays they write
// their posts to and which they read from. Others then look for their posts on the write
// relays (the "outbox model").
//
//   ["r", "wss://a.example"]          read and write
//   ["r", "wss://b.example", "write"] write only
//   ["r", "wss://c.example", "read"]  read only

import type { Event } from "nostr-tools";
import { normalizeURL } from "nostr-tools/utils";

export const RELAY_LIST_KIND = 10002;

export type RelayEntry = { url: string; read: boolean; write: boolean };

/**
 * The relay URL in one standard spelling, so "WS://Localhost:8001/" and "ws://localhost:8001"
 * are the same relay. Returns null for anything that isn't a ws:// or wss:// URL.
 */
export function normalizeRelayUrl(input: string): string | null {
  const text = input.trim();
  if (!/^wss?:\/\/[^\s/]/i.test(text)) return null;
  try {
    const url = normalizeURL(text);
    // normalizeURL keeps the scheme it was given, so check again after it.
    return /^wss?:\/\//.test(url) ? url : null;
  } catch {
    return null;
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Why this relay address can't be used, or null if it can. The site is served over https,
 * and browsers block ws:// from an https page, so ws:// is only for relays on this computer.
 */
export function relayUrlProblem(input: string): string | null {
  const url = normalizeRelayUrl(input);
  if (!url) return "A relay address starts with wss:// (or ws:// for a relay on this computer).";
  if (url.startsWith("ws://") && !LOCAL_HOSTS.has(new URL(url).hostname)) {
    return "Use wss://. Browsers block ws:// relays on a secure (https) page; ws:// only works for relays on this computer (localhost).";
  }
  return null;
}

/** The relays in a kind 10002 event. Broken, repeated and unusable entries are skipped. */
export function parseRelayList(event: Event): RelayEntry[] {
  const byUrl = new Map<string, RelayEntry>();
  for (const tag of event.tags) {
    if (tag[0] !== "r" || typeof tag[1] !== "string") continue;
    const url = normalizeRelayUrl(tag[1]);
    if (!url || relayUrlProblem(url)) continue;
    const marker = tag[2];
    const read = marker === undefined || marker === "" || marker === "read";
    const write = marker === undefined || marker === "" || marker === "write";
    if (!read && !write) continue;
    const old = byUrl.get(url);
    byUrl.set(url, { url, read: read || !!old?.read, write: write || !!old?.write });
  }
  return [...byUrl.values()];
}

export function relayListTags(entries: RelayEntry[]): string[][] {
  return entries
    .filter((entry) => entry.read || entry.write)
    .map((entry) => {
      if (entry.read && entry.write) return ["r", entry.url];
      return ["r", entry.url, entry.read ? "read" : "write"];
    });
}

/**
 * The list with our relay in it as read and write, first. The campus feed lives there and
 * only members can post there, so it can't be dropped.
 */
export function withOurRelay(entries: RelayEntry[], ourUrl: string): RelayEntry[] {
  const our = normalizeRelayUrl(ourUrl) ?? ourUrl;
  return [
    { url: our, read: true, write: true },
    ...entries.filter((entry) => entry.url !== our && (entry.read || entry.write)),
  ];
}

export const writeRelays = (entries: RelayEntry[]) =>
  entries.filter((entry) => entry.write).map((entry) => entry.url);

export const readRelays = (entries: RelayEntry[]) =>
  entries.filter((entry) => entry.read).map((entry) => entry.url);

/**
 * Of two versions of a replaceable event, the one to keep: the newest, or on a tie the
 * lower id (NIP-01). Same rule as upsertFeedItem and the server.
 */
export function newer(a: Event | null | undefined, b: Event): Event {
  if (!a) return b;
  if (b.created_at > a.created_at) return b;
  if (b.created_at === a.created_at && b.id < a.id) return b;
  return a;
}

export type Need = { pubkey: string; writeRelays: string[] };

/**
 * Which relay to ask for whose posts: one REQ per relay, never one per person.
 *
 * Each person is read from up to `perPerson` of their write relays, choosing relays that
 * cover the most people first, so a handful of sockets covers everyone. People with no
 * relay list, or whose relays didn't fit in `maxRelays`, are read from our relay.
 */
export function planOutbox(
  needs: Need[],
  ourUrl: string,
  { perPerson = 2, maxRelays = 8 }: { perPerson?: number; maxRelays?: number } = {},
): Map<string, string[]> {
  const our = normalizeRelayUrl(ourUrl) ?? ourUrl;
  const plan = new Map<string, Set<string>>();
  const add = (url: string, pubkey: string) => {
    if (!plan.has(url)) plan.set(url, new Set());
    plan.get(url)!.add(pubkey);
  };

  // How many people still need each relay.
  const remaining = new Map<string, number>();
  const chosen = new Map<string, number>();
  for (const need of needs) {
    chosen.set(need.pubkey, 0);
    for (const url of need.writeRelays) remaining.set(url, (remaining.get(url) ?? 0) + 1);
  }

  // Our relay is always open, so it costs nothing and goes first.
  const order = [...remaining.keys()].sort((a, b) => {
    if (a === our) return -1;
    if (b === our) return 1;
    return remaining.get(b)! - remaining.get(a)! || (a < b ? -1 : 1);
  });

  let extra = 0;
  for (const url of order) {
    const takers = needs.filter(
      (need) => need.writeRelays.includes(url) && chosen.get(need.pubkey)! < perPerson,
    );
    if (takers.length === 0) continue;
    if (url !== our) {
      if (extra >= maxRelays) continue;
      extra += 1;
    }
    for (const need of takers) {
      add(url, need.pubkey);
      chosen.set(need.pubkey, chosen.get(need.pubkey)! + 1);
    }
  }

  // Everyone is also asked for on our relay if nothing else covers them.
  for (const need of needs) {
    if (chosen.get(need.pubkey) === 0) add(our, need.pubkey);
  }

  const result = new Map<string, string[]>();
  for (const [url, pubkeys] of plan) {
    if (pubkeys.size > 0) result.set(url, [...pubkeys].sort());
  }
  return result;
}
