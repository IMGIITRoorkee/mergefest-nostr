import { useEffect, useState } from "react";
import type { Event } from "nostr-tools";
import { RELAY_URL } from "../lib/relay";

type Proof = {
  status: string;
  entry?: {
    event_id: string;
    event_commitment: string;
    first_seen_at: number;
    created_at: number;
    type?: string;
    reason?: string;
    pubkey?: string;
    index?: number;
  };
  moderations?: Array<{
    status: string;
    entry: NonNullable<Proof["entry"]>;
    index?: number;
    tree_size?: number;
    root?: string;
    proof?: string[];
    checkpoint?: NonNullable<Proof["checkpoint"]>;
  }>;
  deleted_by?: { deletion_event_id: string; author_pubkey: string };
  checkpoint?: {
    tree_size: number;
    root_hash: string;
    timestamp: number;
    key_id: string;
    signature: string;
    public_key: string;
  };
  timestamp_discrepancy?: boolean;
  index?: number;
  tree_size?: number;
  root?: string;
  proof?: string[];
  event_commitment?: string;
};

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return new Uint8Array();
  return Uint8Array.from(hex.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16));
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

function concat(...values: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(values.reduce((sum, value) => sum + value.length, 0));
  let offset = 0;
  values.forEach((value) => {
    result.set(value, offset);
    offset += value.length;
  });
  return result;
}

async function verify(proof: Proof, event?: Event): Promise<boolean> {
  if (
    !proof.entry ||
    proof.index === undefined ||
    proof.tree_size === undefined ||
    !proof.root ||
    !proof.proof ||
    !proof.checkpoint
  )
    return false;
  const isModeration = proof.entry.type?.startsWith("moderation-") ?? false;
  if (
    (!event && !isModeration) ||
    proof.index < 0 ||
    proof.index >= proof.tree_size ||
    proof.checkpoint.tree_size !== proof.tree_size ||
    !Number.isSafeInteger(proof.index) ||
    !Number.isSafeInteger(proof.tree_size) ||
    !Number.isSafeInteger(proof.checkpoint.timestamp) ||
    proof.checkpoint.root_hash !== proof.root ||
    !/^[0-9a-f]{64}$/i.test(proof.root) ||
    !/^[0-9a-f]{64}$/i.test(proof.checkpoint.public_key) ||
    !/^[0-9a-f]{128}$/i.test(proof.checkpoint.signature) ||
    !/^[0-9a-f]{64}$/i.test(proof.checkpoint.key_id)
  )
    return false;
  if (event && event.id !== proof.entry.event_id) return false;
  if (
    isModeration &&
    (!proof.entry.type ||
      !["moderation-hide", "moderation-unhide"].includes(proof.entry.type) ||
      (proof.entry.reason !== undefined &&
        !["spam", "harassment", "privacy", "other", "restored"].includes(proof.entry.reason)))
  )
    return false;
  let commitment: string;
  if (isModeration) {
    const material =
      proof.entry.reason === undefined
        ? `moderation:${proof.entry.pubkey}:${proof.entry.event_id}:${proof.entry.type === "moderation-hide"}:${proof.entry.index}`
        : `moderation:${proof.entry.pubkey}:${proof.entry.event_id}:${proof.entry.type === "moderation-hide"}:${proof.entry.reason}:${proof.entry.index}`;
    commitment = Array.from(await sha256(new TextEncoder().encode(material)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  } else {
    if (!event) return false;
    const canonicalEvent = {
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      sig: event.sig,
    };
    commitment = Array.from(
      await sha256(new TextEncoder().encode(stable(canonicalEvent))),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
  }
  if (commitment !== proof.entry.event_commitment) return false;
  let hash = await sha256(
    concat(new Uint8Array([0]), new TextEncoder().encode(stable(proof.entry))),
  );
  let fn = proof.index;
  let sn = proof.tree_size - 1;
  for (const hex of proof.proof) {
    const sibling = fromHex(hex);
    if (sibling.length !== 32) return false;
    if ((fn & 1) === 1 || fn === sn) {
      hash = await sha256(concat(new Uint8Array([1]), sibling, hash));
      while (fn !== 0 && (fn & 1) === 0) {
        fn >>= 1;
        sn >>= 1;
      }
    } else hash = await sha256(concat(new Uint8Array([1]), hash, sibling));
    fn >>= 1;
    sn >>= 1;
  }
  if (
    sn !== 0 ||
    Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("") !== proof.root ||
    proof.checkpoint.root_hash !== proof.root
  )
    return false;
  const publicKey = fromHex(proof.checkpoint.public_key);
  const keyId = Array.from(await sha256(publicKey), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  if (keyId !== proof.checkpoint.key_id.toLowerCase()) return false;
  const payload = new TextEncoder().encode(
    stable({
      version: 1,
      tree_size: proof.checkpoint.tree_size,
      root_hash: proof.checkpoint.root_hash,
      timestamp: proof.checkpoint.timestamp,
    }),
  );
  const key = await crypto.subtle.importKey(
    "raw",
    publicKey as BufferSource,
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    "Ed25519",
    key,
    fromHex(proof.checkpoint.signature) as BufferSource,
    payload as BufferSource,
  );
}

function apiBase() {
  return RELAY_URL.replace(/^ws:/, "http:").replace(/^wss:/, "https:");
}

export function TransparencyStatus({
  eventId,
  createdAt,
  event,
}: {
  eventId: string;
  createdAt: number;
  event?: Event;
}) {
  const [proof, setProof] = useState<Proof | null>(null);
  useEffect(() => {
    let active = true;
    fetch(`${apiBase()}/api/transparency/${eventId}`)
      .then((response) => response.json() as Promise<Proof>)
      .then(async (result) => {
        if (result.status === "included") {
          if (!(await verify(result, event))) result.status = "invalid";
          else {
            for (const moderation of result.moderations ?? []) {
              if (moderation.status === "included" && !(await verify(moderation as Proof, event))) {
                result.status = "invalid";
                break;
              }
            }
          }
        }
        if (active) setProof(result);
      })
      .catch(() => active && setProof({ status: "invalid" }));
    return () => {
      active = false;
    };
  }, [eventId, event]);

  if (!proof || proof.status === "unsupported" || proof.status === "missing") return null;
  const label =
    proof.status === "deleted"
      ? "Removed by author's NIP-09 deletion"
      : proof.status === "legacy"
        ? "Published before transparency logging began"
        : proof.status === "pending"
          ? "Awaiting signed log checkpoint"
          : proof.status === "included"
            ? proof.entry?.type === "deletion"
              ? "NIP-09 deletion included in relay's public log"
              : "Included in relay's public log"
            : proof.status === "inconsistent"
              ? "Relay log history is inconsistent"
              : "Log proof could not be verified";
  const summary = proof.entry?.type?.startsWith("moderation-")
    ? "Moderation decision included in relay's public log"
    : label;
  return (
    <details className="transparency-status">
      <summary>{summary}</summary>
      {proof.entry && (
        <div className="transparency-details">
          <span>Author timestamp: {new Date(createdAt * 1000).toLocaleString()}</span>
          <span>
            Relay first seen: {new Date(proof.entry.first_seen_at * 1000).toLocaleString()}
          </span>
          {proof.timestamp_discrepancy && (
            <strong role="status">Author timestamp differs from relay's first-seen time</strong>
          )}
          {proof.entry.type?.startsWith("moderation-") && (
            <span>
              {proof.entry.type === "moderation-hide" ? "Hidden" : "Restored"} · reason:{" "}
              {proof.entry.reason ?? "not recorded in legacy entry"} · moderator:{" "}
              {proof.entry.pubkey}
            </span>
          )}
          {proof.moderations?.map((moderation, index) => (
            <span key={`${moderation.entry.created_at}:${index}`}>
              {moderation.status === "included" ? "Verified" : "Pending checkpoint"} · moderation{" "}
              {moderation.entry.type === "moderation-hide" ? "hide" : "restore"} · reason:{" "}
              {moderation.entry.reason ?? "not recorded in legacy entry"} · moderator:{" "}
              {moderation.entry.pubkey}
            </span>
          ))}
          {proof.checkpoint && (
            <span>
              Signed checkpoint: {proof.checkpoint.tree_size} entries ·{" "}
              {new Date(proof.checkpoint.timestamp * 1000).toLocaleString()}
            </span>
          )}
          <span>
            Inclusion shows the relay committed to this event; it does not prove the post is true.
          </span>
        </div>
      )}
      {proof.deleted_by && (
        <div className="transparency-details">
          <span>
            Relay accepted deletion from author {proof.deleted_by.author_pubkey} · event{" "}
            {proof.deleted_by.deletion_event_id}
          </span>
        </div>
      )}
    </details>
  );
}
