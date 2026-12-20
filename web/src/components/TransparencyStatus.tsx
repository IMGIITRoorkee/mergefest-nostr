import { useEffect, useState } from "react";
import { verifyEvent } from "nostr-tools";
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
  checkpoint?: { tree_size: number; root_hash: string; timestamp: number; event: Event };
  timestamp_discrepancy?: boolean;
  index?: number;
  tree_size?: number;
  root?: string;
  proof?: string[];
  event_commitment?: string;
};

type TreeHead = { tree_size: number; root_hash: string; timestamp: number; event: Event };
const LAST_CHECKED_HEAD = "chaupal:transparency:last-tree-head";
const TREE_HEAD_KIND = 30078;
const TREE_HEAD_TAG = "chaupal-transparency-head";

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

function verifyTreeHead(head: TreeHead): boolean {
  try {
    const { event } = head;
    return (
      Number.isSafeInteger(head.tree_size) &&
      head.tree_size >= 0 &&
      Number.isSafeInteger(head.timestamp) &&
      /^[0-9a-f]{64}$/i.test(head.root_hash) &&
      event.kind === TREE_HEAD_KIND &&
      event.created_at === head.timestamp &&
      event.tags.length === 2 &&
      event.tags[0]?.[0] === "d" &&
      event.tags[0]?.[1] === `${TREE_HEAD_TAG}:${head.tree_size}:${head.root_hash}` &&
      event.tags[1]?.[0] === "t" &&
      event.tags[1]?.[1] === TREE_HEAD_TAG &&
      verifyEvent({ ...event }) &&
      stable(JSON.parse(event.content)) ===
        stable({
          version: 1,
          tree_size: head.tree_size,
          root_hash: head.root_hash,
          timestamp: head.timestamp,
        })
    );
  } catch {
    return false;
  }
}

async function verifyConsistency(
  oldSize: number,
  newSize: number,
  oldRoot: string,
  newRoot: string,
  proof: string[],
): Promise<boolean> {
  const oldHash = fromHex(oldRoot);
  const newHash = fromHex(newRoot);
  const nodes = proof.map(fromHex);
  if (
    !Number.isSafeInteger(oldSize) ||
    !Number.isSafeInteger(newSize) ||
    oldSize < 0 ||
    oldSize > newSize ||
    oldHash.length !== 32 ||
    newHash.length !== 32 ||
    nodes.some((node) => node.length !== 32)
  )
    return false;
  if (oldSize === 0) {
    const empty = await sha256(new Uint8Array());
    return oldHash.every((byte, index) => byte === empty[index]) && nodes.length === 0;
  }
  if (oldSize === newSize) return nodes.length === 0 && oldRoot === newRoot;
  let fn = oldSize - 1;
  let sn = newSize - 1;
  while (fn & 1) {
    fn >>= 1;
    sn >>= 1;
  }
  let fr: Uint8Array;
  let sr: Uint8Array;
  let offset = 0;
  if (fn === 0) fr = sr = oldHash;
  else {
    if (!nodes.length) return false;
    fr = sr = nodes[0];
    offset = 1;
  }
  for (; offset < nodes.length; offset++) {
    const node = nodes[offset];
    if (sn === 0) return false;
    if ((fn & 1) === 1 || fn === sn) {
      fr = await sha256(concat(new Uint8Array([1]), node, fr));
      sr = await sha256(concat(new Uint8Array([1]), node, sr));
      while (fn !== 0 && (fn & 1) === 0) {
        fn >>= 1;
        sn >>= 1;
      }
    } else sr = await sha256(concat(new Uint8Array([1]), sr, node));
    fn >>= 1;
    sn >>= 1;
  }
  return (
    sn === 0 &&
    fr.every((byte, index) => byte === oldHash[index]) &&
    sr.every((byte, index) => byte === newHash[index])
  );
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
    !proof.checkpoint.event
  )
    return false;
  if (event && event.id !== proof.entry.event_id) return false;
  if (
    isModeration &&
    (!proof.entry.type || !["moderation-hide", "moderation-unhide"].includes(proof.entry.type))
  )
    return false;
  let commitment: string;
  if (isModeration) {
    const material = `moderation:${proof.entry.pubkey}:${proof.entry.event_id}:${proof.entry.type === "moderation-hide"}:${proof.entry.index}`;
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
  const headEvent = proof.checkpoint.event;
  try {
    return (
      verifyEvent({ ...headEvent }) &&
      headEvent.kind === 30078 &&
      headEvent.created_at === proof.checkpoint.timestamp &&
      headEvent.tags[0]?.[0] === "d" &&
      headEvent.tags[0]?.[1] ===
        `chaupal-transparency-head:${proof.checkpoint.tree_size}:${proof.checkpoint.root_hash}` &&
      headEvent.tags[1]?.[0] === "t" &&
      headEvent.tags[1]?.[1] === "chaupal-transparency-head" &&
      JSON.parse(headEvent.content).tree_size === proof.checkpoint.tree_size &&
      JSON.parse(headEvent.content).root_hash === proof.checkpoint.root_hash &&
      JSON.parse(headEvent.content).timestamp === proof.checkpoint.timestamp
    );
  } catch {
    return false;
  }
}

function apiBase() {
  return RELAY_URL.replace(/^ws:/, "http:").replace(/^wss:/, "https:");
}

async function checkSavedHead(setWarning: (message: string) => void): Promise<void> {
  let saved: TreeHead | null = null;
  try {
    const raw = localStorage.getItem(LAST_CHECKED_HEAD);
    if (raw) {
      saved = JSON.parse(raw) as TreeHead;
      if (!verifyTreeHead(saved)) {
        setWarning(
          "This browser's saved transparency checkpoint is invalid; comparison is paused.",
        );
        return;
      }
    }
    const url = new URL(`${apiBase()}/api/transparency/head`);
    if (saved) url.searchParams.set("from_size", String(saved.tree_size));
    const response = await fetch(url.toString());
    if (!response.ok) throw new Error("tree-head request failed");
    const result = (await response.json()) as
      TreeHead | { head: TreeHead; consistency_proof: string[] } | { status: string };
    if ("status" in result && result.status === "awaiting") return;
    const head = saved ? (result as { head: TreeHead }).head : (result as TreeHead);
    if (!verifyTreeHead(head)) {
      setWarning("The relay returned a tree head this browser couldn't verify.");
      return;
    }
    if (saved && head.tree_size < saved.tree_size) {
      setWarning(
        `The relay's tree head rolled back from ${saved.tree_size} to ${head.tree_size} entries.`,
      );
      return;
    }
    if (saved && head.tree_size === saved.tree_size && head.root_hash !== saved.root_hash) {
      setWarning(`The relay reported conflicting roots at ${head.tree_size} entries.`);
      return;
    }
    if (saved && head.tree_size > saved.tree_size) {
      const consistency = result as { consistency_proof: string[] };
      if (
        !Array.isArray(consistency.consistency_proof) ||
        !(await verifyConsistency(
          saved.tree_size,
          head.tree_size,
          saved.root_hash,
          head.root_hash,
          consistency.consistency_proof,
        ))
      ) {
        setWarning("The new tree head does not extend this browser's saved checkpoint.");
        return;
      }
    }
    const latestRaw = localStorage.getItem(LAST_CHECKED_HEAD);
    const latest = latestRaw ? (JSON.parse(latestRaw) as TreeHead) : null;
    if (latest && latest.tree_size > head.tree_size) return;
    if (latest && latest.tree_size === head.tree_size && latest.root_hash !== head.root_hash) {
      setWarning(`The relay reported conflicting roots at ${head.tree_size} entries.`);
      return;
    }
    localStorage.setItem(LAST_CHECKED_HEAD, JSON.stringify(head));
    setWarning("");
  } catch {
    setWarning("Could not compare the relay's tree head with this browser's saved checkpoint.");
  }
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
  const [lineageWarning, setLineageWarning] = useState("");
  const supported = !event || [1, 5, 31922, 31923].includes(event.kind);
  useEffect(() => {
    if (!supported) return;
    let active = true;
    void checkSavedHead((message) => active && setLineageWarning(message));
    const responsePromise = fetch(`${apiBase()}/api/transparency/${eventId}`);
    if (!responsePromise) return;
    responsePromise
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
  }, [eventId, event, supported]);

  if (!proof || proof.status === "unsupported" || proof.status === "missing")
    return lineageWarning ? (
      <p className="transparency-warning" role="alert">
        {lineageWarning}
      </p>
    ) : null;
  const label =
    proof.status === "legacy"
      ? "Not in a signed log; published before logging began"
      : proof.status === "pending"
        ? "Not in a signed log yet"
        : proof.status === "included"
          ? `In the relay's public log since ${new Date(
              (proof.entry?.first_seen_at ?? createdAt) * 1000,
            )
              .toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
              .toLowerCase()}`
          : "The relay couldn't prove this post is in its log";
  return (
    <>
      {lineageWarning && (
        <p className="transparency-warning" role="alert">
          {lineageWarning}
        </p>
      )}
      <details className="transparency-status">
        <summary>{label}</summary>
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
                {proof.entry.type === "moderation-hide" ? "Hide" : "Restore"} · admin key:{" "}
                {proof.entry.pubkey}
              </span>
            )}
            {proof.moderations?.map((moderation, index) => (
              <span key={`${moderation.entry.created_at}:${index}`}>
                {moderation.status === "included"
                  ? `In relay's public log since ${new Date(moderation.entry.first_seen_at * 1000)
                      .toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
                      .toLowerCase()}`
                  : "Not in a signed log yet"}{" "}
                · moderation {moderation.entry.type === "moderation-hide" ? "hide" : "restore"} ·
                admin key: {moderation.entry.pubkey}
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
      </details>
    </>
  );
}
