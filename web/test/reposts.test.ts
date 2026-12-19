import { describe, expect, it, vi } from "vitest";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type Event,
} from "nostr-tools";
import {
  buildRepostEvent,
  parseEmbeddedRepost,
  REPOST_KIND,
  resolveRepostEvent,
  resolveRepostTarget,
} from "../src/lib/posts";

function makePost(sk: Uint8Array, content: string, created_at = 1765000000): Event {
  return finalizeEvent({ kind: 1, created_at, tags: [], content }, sk);
}

describe("NIP-18 repost helpers", () => {
  it("builds a kind 6 repost targeting the root original on repost-of-a-repost chains", () => {
    const aliceSk = generateSecretKey();
    const bobSk = generateSecretKey();
    const meeraSk = generateSecretKey();

    const original = makePost(aliceSk, "Original announcement");
    const bobRepost = buildRepostEvent(original, bobSk, "ws://localhost:8000");
    const byId = new Map<string, Event>([
      [original.id, original],
      [bobRepost.id, bobRepost],
    ]);

    const rootTarget = resolveRepostTarget(bobRepost, (id) => byId.get(id));
    expect(rootTarget.id).toBe(original.id);

    const meeraRepost = buildRepostEvent(bobRepost, meeraSk, "ws://localhost:8000", (id) =>
      byId.get(id),
    );
    expect(meeraRepost.kind).toBe(REPOST_KIND);
    expect(meeraRepost.tags).toContainEqual(["e", original.id, "ws://localhost:8000"]);
    expect(meeraRepost.tags).toContainEqual(["p", getPublicKey(aliceSk)]);
    expect(parseEmbeddedRepost(meeraRepost)?.id).toBe(original.id);
  });

  it("verifies valid embedded content without hitting the relay", async () => {
    const aliceSk = generateSecretKey();
    const meeraSk = generateSecretKey();
    const original = makePost(aliceSk, "Signed note");
    const repost = buildRepostEvent(original, meeraSk);
    const fetchById = vi.fn(async () => null);

    const res = await resolveRepostEvent(repost, {
      isHidden: () => false,
      fetchById,
      verifyEventFn: verifyEvent,
    });

    expect(res).toEqual({
      status: "ok",
      original,
      verified: true,
      source: "embedded",
    });
    expect(fetchById).not.toHaveBeenCalled();
  });

  it("falls back to relay fetch on forged or empty embedded content", async () => {
    const aliceSk = generateSecretKey();
    const meeraSk = generateSecretKey();
    const original = makePost(aliceSk, "Real note");

    const forgedOriginal: Event = { ...original, content: "Tampered text" };
    const forgedRepost = finalizeEvent(
      {
        kind: REPOST_KIND,
        created_at: 1765000100,
        tags: [
          ["e", original.id],
          ["p", original.pubkey],
        ],
        content: JSON.stringify(forgedOriginal),
      },
      meeraSk,
    );

    const emptyRepost = finalizeEvent(
      {
        kind: REPOST_KIND,
        created_at: 1765000200,
        tags: [
          ["e", original.id],
          ["p", original.pubkey],
        ],
        content: "",
      },
      meeraSk,
    );

    const fetchById = vi.fn(async (id: string) => (id === original.id ? original : null));

    const fromForged = await resolveRepostEvent(forgedRepost, {
      isHidden: () => false,
      fetchById,
      verifyEventFn: verifyEvent,
    });
    const fromEmpty = await resolveRepostEvent(emptyRepost, {
      isHidden: () => false,
      fetchById,
      verifyEventFn: verifyEvent,
    });

    expect(fromForged).toEqual({ status: "ok", original, verified: true, source: "relay" });
    expect(fromEmpty).toEqual({ status: "ok", original, verified: true, source: "relay" });
    expect(fetchById).toHaveBeenCalledTimes(2);
  });

  it("marks reposts of hidden originals as hidden", async () => {
    const aliceSk = generateSecretKey();
    const meeraSk = generateSecretKey();
    const original = makePost(aliceSk, "Hidden note");
    const repost = buildRepostEvent(original, meeraSk);
    const fetchById = vi.fn(async () => original);

    const res = await resolveRepostEvent(repost, {
      isHidden: (id) => id === original.id,
      fetchById,
      verifyEventFn: verifyEvent,
    });

    expect(res).toEqual({ status: "hidden", targetId: original.id });
    expect(fetchById).not.toHaveBeenCalled();
  });
});
