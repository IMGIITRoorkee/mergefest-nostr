import { getPublicKey, nip19, verifyEvent, type Event, type Relay } from "nostr-tools";
import { unwrapEvent } from "nostr-tools/nip17";
import { createRumor, createSeal, createWrap } from "nostr-tools/nip59";
import { v2 as nip44 } from "nostr-tools/nip44";
import { nowSeconds } from "./clock";
import type { Handles } from "./handles";

export const GIFT_WRAP_KIND = 1059;
export const SEAL_KIND = 13;
export const DM_KIND = 14;

/**
 * NIP-59 randomizes outer gift-wrap created_at up to 2 days in the past.
 * On reconnect we look back 49 hours from the last connected timestamp and
 * deduplicate by outer event id / inner rumor id so newly arrived messages
 * with backdated outer timestamps are never missed.
 */
export const RECONNECT_LOOKBACK_SECONDS = 2 * 86_400 + 3_600;

export type DirectMessage = {
  id: string;
  wrapId: string;
  sender: string;
  recipient: string;
  peer: string;
  content: string;
  createdAt: number;
};

export type Conversation = {
  peer: string;
  messages: DirectMessage[];
  lastMessage: DirectMessage;
  isRequest: boolean;
  isVerifiedMember: boolean;
  unreadCount: number;
};

function pendingKey(pubkey: string): string {
  return `chaupal:dm-pending:${pubkey}`;
}

function readAtKey(pubkey: string): string {
  return `chaupal:dm-read-at:${pubkey}`;
}

function acceptedKey(pubkey: string): string {
  return `chaupal:dm-accepted:${pubkey}`;
}

/** Return the `since` timestamp to request on reconnect so 2-day backdated wraps aren't missed. */
export function dmReconnectSince(lastConnectedAt: number): number {
  return Math.max(0, lastConnectedAt - RECONNECT_LOOKBACK_SECONDS);
}

/**
 * Build two NIP-17 gift-wrapped kind 1059 events (one for recipient, one self-copy for sender)
 * using nostr-tools/nip17, returned in randomized order.
 */
export function wrapDirectMessage(
  senderSecretKey: Uint8Array,
  recipientPubkey: string,
  text: string,
  createdAt: number = nowSeconds(),
): Event[] {
  const senderPubkey = getPublicKey(senderSecretKey);
  const rumor = createRumor(
    {
      kind: DM_KIND,
      created_at: createdAt,
      tags: [["p", recipientPubkey]],
      content: text,
    },
    senderSecretKey,
  );
  const recipientWrap = createWrap(
    createSeal(rumor, senderSecretKey, recipientPubkey),
    recipientPubkey,
  ) as Event;
  const selfWrap = createWrap(
    createSeal(rumor, senderSecretKey, senderPubkey),
    senderPubkey,
  ) as Event;
  return Math.random() < 0.5 ? [recipientWrap, selfWrap] : [selfWrap, recipientWrap];
}

/**
 * Decrypt and verify a NIP-17 / NIP-59 kind 1059 gift wrap addressed to `myPubkey`.
 * Returns null if decryption fails, signatures are invalid, or seal.pubkey !== rumor.pubkey.
 */
export function unwrapDirectMessage(
  wrap: Event,
  mySecretKey: Uint8Array,
  myPubkey: string,
): DirectMessage | null {
  if (wrap.kind !== GIFT_WRAP_KIND) return null;
  const targetedToMe = wrap.tags.some((t) => t[0] === "p" && t[1] === myPubkey);
  if (!targetedToMe) return null;
  if (!verifyEvent(wrap)) return null;

  try {
    // Verify the outer seal signature and sender pubkey so a sender cannot spoof rumor.pubkey.
    const wrapConvKey = nip44.utils.getConversationKey(mySecretKey, wrap.pubkey);
    const seal = JSON.parse(nip44.decrypt(wrap.content, wrapConvKey)) as Event;
    if (seal.kind !== SEAL_KIND || !verifyEvent(seal)) return null;

    const rumor = unwrapEvent(wrap, mySecretKey);
    if (rumor.kind !== DM_KIND) return null;
    if (rumor.pubkey !== seal.pubkey) return null;

    const pTags = rumor.tags
      .filter((t) => t[0] === "p" && typeof t[1] === "string" && t[1].length > 0)
      .map((t) => t[1]);

    let peer: string;
    let recipient: string;
    if (rumor.pubkey === myPubkey) {
      recipient = pTags.find((pk) => pk !== myPubkey) ?? myPubkey;
      peer = recipient;
    } else {
      if (!pTags.includes(myPubkey)) return null;
      recipient = myPubkey;
      peer = rumor.pubkey;
    }

    return {
      id: rumor.id,
      wrapId: wrap.id,
      sender: rumor.pubkey,
      recipient,
      peer,
      content: rumor.content,
      createdAt: rumor.created_at,
    };
  } catch {
    return null;
  }
}

export function loadPendingWraps(myPubkey: string): Event[] {
  try {
    const raw = localStorage.getItem(pendingKey(myPubkey));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Event[]) : [];
  } catch {
    return [];
  }
}

function savePendingWraps(myPubkey: string, wraps: Event[]): void {
  try {
    if (wraps.length === 0) {
      localStorage.removeItem(pendingKey(myPubkey));
    } else {
      localStorage.setItem(pendingKey(myPubkey), JSON.stringify(wraps));
    }
  } catch {
    // Ignore storage quota errors.
  }
}

export function queuePendingWraps(myPubkey: string, wraps: Event[]): void {
  const existing = loadPendingWraps(myPubkey);
  const seen = new Set(existing.map((w) => w.id));
  const merged = [...existing];
  for (const w of wraps) {
    if (!seen.has(w.id)) {
      seen.add(w.id);
      merged.push(w);
    }
  }
  savePendingWraps(myPubkey, merged);
}

export function removePendingWrap(myPubkey: string, wrapId: string): void {
  const remaining = loadPendingWraps(myPubkey).filter((w) => w.id !== wrapId);
  savePendingWraps(myPubkey, remaining);
}

/**
 * Publish any gift wraps that remained queued in localStorage (e.g. if the tab closed mid-send).
 * Returns the number of wraps successfully published.
 */
export async function flushPendingWraps(relay: Relay, myPubkey: string): Promise<number> {
  const pending = loadPendingWraps(myPubkey);
  let sent = 0;
  for (const wrap of pending) {
    try {
      await relay.publish(wrap);
      removePendingWrap(myPubkey, wrap.id);
      sent += 1;
    } catch {
      // Keep remaining wraps queued for the next reconnect.
    }
  }
  return sent;
}

/**
 * Wrap a DM into two kind 1059 events, persist them in localStorage before sending,
 * publish in randomized order, and remove each wrap from localStorage once accepted.
 */
export async function sendDirectMessage(
  relay: Relay,
  senderSecretKey: Uint8Array,
  myPubkey: string,
  recipientPubkey: string,
  text: string,
  createdAt: number = nowSeconds(),
): Promise<DirectMessage> {
  const wraps = wrapDirectMessage(senderSecretKey, recipientPubkey, text, createdAt);
  queuePendingWraps(myPubkey, wraps);

  let selfMessage: DirectMessage | null = null;
  for (const wrap of wraps) {
    if (!selfMessage) {
      selfMessage = unwrapDirectMessage(wrap, senderSecretKey, myPubkey);
    }
  }

  let firstError: unknown = null;
  for (const wrap of wraps) {
    try {
      await relay.publish(wrap);
      removePendingWrap(myPubkey, wrap.id);
    } catch (err) {
      if (firstError === null) firstError = err;
    }
  }
  if (firstError !== null) {
    throw firstError instanceof Error ? firstError : new Error(String(firstError));
  }

  if (selfMessage) return selfMessage;
  return {
    id: `${createdAt}-${recipientPubkey}`,
    wrapId: wraps[0]?.id ?? "",
    sender: myPubkey,
    recipient: recipientPubkey,
    peer: recipientPubkey,
    content: text,
    createdAt,
  };
}

export function loadReadAt(myPubkey: string): Map<string, number> {
  try {
    const raw = localStorage.getItem(readAtKey(myPubkey));
    if (!raw) return new Map();
    const obj = JSON.parse(raw) as Record<string, number>;
    return new Map(Object.entries(obj).filter(([, v]) => typeof v === "number"));
  } catch {
    return new Map();
  }
}

export function saveReadAt(myPubkey: string, readAt: ReadonlyMap<string, number>): void {
  try {
    localStorage.setItem(readAtKey(myPubkey), JSON.stringify(Object.fromEntries(readAt)));
  } catch {
    // Ignore storage errors.
  }
}

export function loadAcceptedPeers(myPubkey: string): Set<string> {
  try {
    const raw = localStorage.getItem(acceptedKey(myPubkey));
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr)
      ? new Set(arr.filter((v): v is string => typeof v === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

export function saveAcceptedPeers(myPubkey: string, peers: ReadonlySet<string>): void {
  try {
    localStorage.setItem(acceptedKey(myPubkey), JSON.stringify([...peers]));
  } catch {
    // Ignore storage errors.
  }
}

/** Resolve `@handle`, `handle`, `npub1...`, or 64-char hex pubkey into a hex pubkey. */
export function resolveRecipient(input: string, handles: Handles, myPubkey: string): string {
  const raw = input.trim();
  if (!raw) throw new Error("Enter a @handle, npub, or public key.");

  let pubkey: string | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    pubkey = raw.toLowerCase();
  } else if (raw.startsWith("npub1")) {
    try {
      const decoded = nip19.decode(raw);
      if (decoded.type === "npub") pubkey = decoded.data;
    } catch {
      throw new Error("That doesn't look like a valid npub.");
    }
  } else {
    const cleanHandle = raw.replace(/^@/, "").toLowerCase();
    for (const [pk, handle] of handles.entries()) {
      if (handle.toLowerCase() === cleanHandle) {
        pubkey = pk;
        break;
      }
    }
  }

  if (!pubkey) {
    throw new Error(`No member found for "${raw}".`);
  }
  if (pubkey === myPubkey) {
    throw new Error("Pick someone else to message.");
  }
  return pubkey;
}

/**
 * Deduplicate messages by rumor id, group by conversation peer, sort chronologically by inner
 * rumor created_at, and split into main inbox vs. Message requests.
 */
export function groupConversations(
  messages: readonly DirectMessage[],
  myPubkey: string,
  handles: Handles,
  follows: readonly string[],
  readAt: ReadonlyMap<string, number>,
  acceptedPeers: ReadonlySet<string>,
): { inbox: Conversation[]; requests: Conversation[] } {
  const byId = new Map<string, DirectMessage>();
  for (const msg of messages) {
    if (!byId.has(msg.id)) byId.set(msg.id, msg);
  }

  const byPeer = new Map<string, DirectMessage[]>();
  for (const msg of byId.values()) {
    const list = byPeer.get(msg.peer) ?? [];
    list.push(msg);
    byPeer.set(msg.peer, list);
  }

  const followSet = new Set(follows);
  const inbox: Conversation[] = [];
  const requests: Conversation[] = [];

  for (const [peer, list] of byPeer.entries()) {
    list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const lastMessage = list[list.length - 1];
    const iSentAny = list.some((m) => m.sender === myPubkey);
    const isVerifiedMember = handles.has(peer);
    const isRequest = !iSentAny && !followSet.has(peer) && !acceptedPeers.has(peer);
    const seenThrough = readAt.get(peer) ?? 0;
    const unreadCount = list.filter(
      (m) => m.sender !== myPubkey && m.createdAt > seenThrough,
    ).length;

    const convo: Conversation = {
      peer,
      messages: list,
      lastMessage,
      isRequest,
      isVerifiedMember,
      unreadCount,
    };
    if (isRequest) {
      requests.push(convo);
    } else {
      inbox.push(convo);
    }
  }

  const byNewest = (a: Conversation, b: Conversation) =>
    b.lastMessage.createdAt - a.lastMessage.createdAt || a.peer.localeCompare(b.peer);
  inbox.sort(byNewest);
  requests.sort(byNewest);
  return { inbox, requests };
}
