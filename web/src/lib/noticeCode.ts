import { encode as encodeQr } from "uqr";
import { schnorr } from "@noble/curves/secp256k1.js";
import { getEventHash, type Event } from "nostr-tools";
import { NOTICE_KIND } from "./events";
import { noticeTag } from "./notices";

// A printed notice carries a QR code that links back to this site. The whole signed event
// goes in the part of the link after "#", which the browser never sends anywhere, so the
// phone can check the signature with no network at all.
//
//   <origin>/#v1.<base64url>   the whole event, checked offline
//   <origin>/#n1.<event id>    only the id, for a post too long to fit; needs internet
//   <origin>/#a1.<base64url>   for a long notice too long to fit; needs internet
//
// The bytes behind a1: id (32), pubkey (32), sig (64), then the notice's "d" tag. An edit
// replaces a long notice on the relay, so the newest version is found by pubkey and "d".
// The signature is over the printed id, which shows the author did sign what was printed.
//
// The bytes behind v1, all numbers big-endian:
//
//   1 byte    format version, always 1
//   1 byte    flags: bit 0 set means the rest is deflate-compressed
//   2 bytes   kind
//   4 bytes   created_at
//   32 bytes  pubkey
//   64 bytes  sig
//   the rest  UTF-8 JSON of [tags, content], compressed or not
//
// The id is left out because it is the hash of everything else, so the phone works it out.

export const FULL_PREFIX = "v1.";
export const ID_PREFIX = "n1.";
export const ADDRESS_PREFIX = "a1.";

const FORMAT_VERSION = 1;
const FLAG_DEFLATE = 1;
const FIXED_BYTES = 104;
const ADDRESS_FIXED_BYTES = 128;

/** Error correction M survives about 15% damage, enough for a scuffed printout. */
export const QR_ECC = "M" as const;
/**
 * Version 20 is 97 x 97 modules. Larger codes get too dense to scan from a notice board at
 * the size we print them, so a notice that needs more falls back to the short link.
 */
export const MAX_QR_VERSION = 20;

const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_128 = /^[0-9a-f]{128}$/;

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream) {
  const writer = stream.writable.getWriter();
  // Not awaited: the stream only takes more once its output is read below.
  writer.write(bytes as Uint8Array<ArrayBuffer>).catch(() => {});
  writer.close().catch(() => {});
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

/** The event as compact bytes, or null if it can't be packed (a kind or time out of range). */
export async function packEvent(event: Event): Promise<Uint8Array | null> {
  if (!Number.isInteger(event.kind) || event.kind < 0 || event.kind > 0xffff) return null;
  if (!Number.isInteger(event.created_at) || event.created_at < 0) return null;
  if (event.created_at > 0xffffffff) return null;
  if (!HEX_64.test(event.pubkey) || !HEX_128.test(event.sig)) return null;

  const body = new TextEncoder().encode(JSON.stringify([event.tags, event.content]));
  // Short notices often come out bigger compressed, so keep whichever is smaller.
  const deflated = await pipe(body, new CompressionStream("deflate-raw"));
  const compress = deflated.length < body.length;
  const rest = compress ? deflated : body;

  const bytes = new Uint8Array(FIXED_BYTES + rest.length);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, FORMAT_VERSION);
  view.setUint8(1, compress ? FLAG_DEFLATE : 0);
  view.setUint16(2, event.kind);
  view.setUint32(4, event.created_at);
  bytes.set(hexToBytes(event.pubkey), 8);
  bytes.set(hexToBytes(event.sig), 40);
  bytes.set(rest, FIXED_BYTES);
  return bytes;
}

function isTags(value: unknown): value is string[][] {
  return (
    Array.isArray(value) &&
    value.every((tag) => Array.isArray(tag) && tag.every((part) => typeof part === "string"))
  );
}

/**
 * The event packed by packEvent, with its id worked out again, or null if the bytes are
 * damaged. This does not check the signature: that's for verifyEvent.
 */
export async function unpackEvent(bytes: Uint8Array): Promise<Event | null> {
  if (bytes.length < FIXED_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(0) !== FORMAT_VERSION) return null;
  const flags = view.getUint8(1);
  if (flags & ~FLAG_DEFLATE) return null;

  let body = bytes.subarray(FIXED_BYTES);
  try {
    if (flags & FLAG_DEFLATE) body = await pipe(body, new DecompressionStream("deflate-raw"));
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [tags, content] = parsed;
    if (!isTags(tags) || typeof content !== "string") return null;

    const unsigned = {
      kind: view.getUint16(2),
      created_at: view.getUint32(4),
      pubkey: bytesToHex(bytes.subarray(8, 40)),
      tags,
      content,
    };
    return { ...unsigned, id: getEventHash(unsigned), sig: bytesToHex(bytes.subarray(40, 104)) };
  } catch {
    return null;
  }
}

export type NoticeLink = {
  url: string;
  /** True when the code carries the whole event and can be checked with no network. */
  offline: boolean;
  /** QR version of the code for `url`. */
  version: number;
};

/** The smallest QR version that holds `text`, or null if it needs more than MAX_QR_VERSION. */
export function qrVersion(text: string): number | null {
  try {
    return encodeQr(text, { ecc: QR_ECC, maxVersion: MAX_QR_VERSION }).version;
  } catch {
    return null;
  }
}

export function shortLink(eventId: string, origin: string): string {
  return `${origin}/#${ID_PREFIX}${eventId}`;
}

/** A long notice as it was printed, when the paper's code couldn't hold all of it. */
export type Printed = { id: string; pubkey: string; identifier: string };

export function addressLink(event: Event, origin: string): string {
  const identifier = new TextEncoder().encode(noticeTag(event, "d"));
  const bytes = new Uint8Array(ADDRESS_FIXED_BYTES + identifier.length);
  bytes.set(hexToBytes(event.id), 0);
  bytes.set(hexToBytes(event.pubkey), 32);
  bytes.set(hexToBytes(event.sig), 64);
  bytes.set(identifier, ADDRESS_FIXED_BYTES);
  return `${origin}/#${ADDRESS_PREFIX}${toBase64Url(bytes)}`;
}

/** Null if the bytes are damaged or the signature isn't the author's over that id. */
function readAddress(bytes: Uint8Array): Printed | null {
  if (bytes.length < ADDRESS_FIXED_BYTES) return null;
  const id = bytes.subarray(0, 32);
  const pubkey = bytes.subarray(32, 64);
  try {
    if (!schnorr.verify(bytes.subarray(64, ADDRESS_FIXED_BYTES), id, pubkey)) return null;
    const rest = bytes.subarray(ADDRESS_FIXED_BYTES);
    const identifier = new TextDecoder("utf-8", { fatal: true }).decode(rest);
    return { id: bytesToHex(id), pubkey: bytesToHex(pubkey), identifier };
  } catch {
    return null;
  }
}

/** The link to print as a QR code: the whole event if it fits, otherwise a way to look it up. */
export async function noticeLink(event: Event, origin: string): Promise<NoticeLink> {
  const bytes = await packEvent(event);
  if (bytes) {
    const url = `${origin}/#${FULL_PREFIX}${toBase64Url(bytes)}`;
    const version = qrVersion(url);
    if (version !== null) return { url, offline: true, version };
  }
  if (event.kind === NOTICE_KIND) {
    const url = addressLink(event, origin);
    const version = qrVersion(url);
    if (version !== null) return { url, offline: false, version };
  }
  const url = shortLink(event.id, origin);
  return { url, offline: false, version: qrVersion(url) ?? MAX_QR_VERSION };
}

export type ScannedCode =
  | { type: "full"; event: Event | null }
  | { type: "id"; id: string | null }
  | { type: "address"; printed: Printed | null }
  | { type: "none" };

/** What a link's "#" part holds: a whole event, an id, or nothing of ours. */
export async function readHash(hash: string): Promise<ScannedCode> {
  const value = hash.startsWith("#") ? hash.slice(1) : hash;
  if (value.startsWith(FULL_PREFIX)) {
    const bytes = fromBase64Url(value.slice(FULL_PREFIX.length));
    return { type: "full", event: bytes ? await unpackEvent(bytes) : null };
  }
  if (value.startsWith(ID_PREFIX)) {
    const id = value.slice(ID_PREFIX.length).toLowerCase();
    return { type: "id", id: HEX_64.test(id) ? id : null };
  }
  if (value.startsWith(ADDRESS_PREFIX)) {
    const bytes = fromBase64Url(value.slice(ADDRESS_PREFIX.length));
    return { type: "address", printed: bytes ? readAddress(bytes) : null };
  }
  return { type: "none" };
}

export function isNoticeHash(hash: string): boolean {
  const value = hash.startsWith("#") ? hash.slice(1) : hash;
  return [FULL_PREFIX, ID_PREFIX, ADDRESS_PREFIX].some((prefix) => value.startsWith(prefix));
}

/** The first 8 characters of the id, in two groups, printed on the paper and on the result. */
export function shortCode(eventId: string): string {
  return `${eventId.slice(0, 4)} ${eventId.slice(4, 8)}`;
}
