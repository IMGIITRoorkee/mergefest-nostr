import { useEffect, useRef, useState } from "react";
import type { Event, Filter, Relay } from "nostr-tools";
import { EOSE_TIMEOUT_MS } from "./relay";
import { publicKeyOf } from "./keys";
import { buildLikeEvent, countLikes } from "./posts";

const POST_KIND = 1;
const REACTION_KIND = 7;
const RELAY_PAGE_LIMIT = 500;
const HIDDEN_LIKES_KEY = "chaupal:hidden-likes";

function readHiddenLikes(): Set<string> {
  try {
    const raw = localStorage.getItem(HIDDEN_LIKES_KEY);
    return raw ? new Set(JSON.parse(raw)) : new Set();
  } catch {
    return new Set();
  }
}

export function useLikes(relay: Relay | null, items: Event[], secretKey?: Uint8Array | null) {
  const [likesById, setLikesById] = useState<Record<string, Event>>({});
  const [hiddenLikes, setHiddenLikes] = useState<Set<string>>(readHiddenLikes);
  useEffect(() => {
    const refresh = () => setHiddenLikes(readHiddenLikes());
    window.addEventListener("chaupal-likes-changed", refresh);
    return () => window.removeEventListener("chaupal-likes-changed", refresh);
  }, []);

  const viewerPubkey = secretKey ? publicKeyOf(secretKey) : null;
  // Track which post IDs already have an active reaction subscription on this relay so
  // arriving posts only subscribe for new IDs without reopening existing subscriptions.
  const subscribedLikeIds = useRef<Set<string>>(new Set());
  const likeSubs = useRef<Array<{ close: () => void }>>([]);
  const likesClosed = useRef(false);

  useEffect(() => {
    likesClosed.current = false;
    subscribedLikeIds.current = new Set();
    likeSubs.current = [];
    return () => {
      likesClosed.current = true;
      for (const sub of likeSubs.current) sub.close();
      likeSubs.current = [];
      subscribedLikeIds.current = new Set();
    };
  }, [relay]);

  useEffect(() => {
    if (!relay) return;
    const activeRelay = relay;
    const newIds = items
      .filter((item) => item.kind === POST_KIND)
      .map((p) => p.id)
      .filter((id) => !subscribedLikeIds.current.has(id));
    if (newIds.length === 0) return;
    for (const id of newIds) subscribedLikeIds.current.add(id);

    function subscribeLikesBatch(ids: string[], until?: number) {
      if (likesClosed.current) return;
      const batch: Event[] = [];
      const filter: Filter =
        until === undefined
          ? { kinds: [REACTION_KIND], "#e": ids, limit: RELAY_PAGE_LIMIT }
          : { kinds: [REACTION_KIND], "#e": ids, until, limit: RELAY_PAGE_LIMIT };

      const sub = activeRelay.subscribe([filter], {
        eoseTimeout: EOSE_TIMEOUT_MS,
        onevent(event) {
          if (event.kind !== REACTION_KIND) return;
          batch.push(event);
          setLikesById((current) =>
            current[event.id] ? current : { ...current, [event.id]: event },
          );
        },
        oneose() {
          if (likesClosed.current || batch.length < RELAY_PAGE_LIMIT) return;
          const oldest = batch.reduce((min, e) => Math.min(min, e.created_at), Infinity);
          if (until !== undefined) sub.close();
          if (!Number.isFinite(oldest)) return;
          const nextUntil = until !== undefined && oldest >= until ? oldest - 1 : oldest;
          subscribeLikesBatch(ids, nextUntil);
        },
      });
      likeSubs.current.push(sub);
    }

    subscribeLikesBatch(newIds);
  }, [relay, items]);

  function setHidden(key: string, hide: boolean) {
    const next = readHiddenLikes();
    if (hide) next.add(key);
    else next.delete(key);
    localStorage.setItem(HIDDEN_LIKES_KEY, JSON.stringify([...next]));
    setHiddenLikes(next);
    window.dispatchEvent(new window.Event("chaupal-likes-changed"));
  }

  async function toggleLike(post: Event) {
    if (!relay || !secretKey || !viewerPubkey) return;
    const { likedByMe } = countLikes(Object.values(likesById), post.id, viewerPubkey);
    const key = `${viewerPubkey}:${post.id}`;

    if (likedByMe) {
      setHidden(key, !hiddenLikes.has(key));
      return;
    }

    const likeEvent = buildLikeEvent(post, secretKey);
    await relay.publish(likeEvent);
    setLikesById((current) =>
      current[likeEvent.id] ? current : { ...current, [likeEvent.id]: likeEvent },
    );
  }

  function likesFor(post: Event) {
    const raw = countLikes(Object.values(likesById), post.id, viewerPubkey);
    const hidden = Boolean(viewerPubkey && hiddenLikes.has(`${viewerPubkey}:${post.id}`));
    return {
      likedByMe: raw.likedByMe && !hidden,
      likeCount: hidden && raw.likedByMe ? Math.max(0, raw.count - 1) : raw.count,
    };
  }
  return { likesFor, toggleLike };
}
