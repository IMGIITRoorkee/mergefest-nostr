import { useEffect, useRef, useState } from "react";
import type { Event, Relay } from "nostr-tools";
import { publicKeyOf } from "./keys";
import { buildLikeEvent, countLikes } from "./posts";
import { createReactionManager, type ReactionManager } from "./reactions";

const HIDDEN_LIKES_KEY = "chaupal:hidden-likes";

function readHiddenLikes(): Set<string> {
  try {
    const raw = localStorage.getItem(HIDDEN_LIKES_KEY);
    return raw ? new Set(JSON.parse(raw)) : new Set();
  } catch {
    return new Set();
  }
}

export function useLikes(
  relay: Relay | null,
  postIds: readonly string[],
  secretKey?: Uint8Array | null,
  visiblePostIds = postIds,
) {
  const [likesById, setLikesById] = useState<Record<string, Event>>({});
  const [hiddenLikes, setHiddenLikes] = useState<Set<string>>(readHiddenLikes);
  useEffect(() => {
    const refresh = () => setHiddenLikes(readHiddenLikes());
    window.addEventListener("chaupal-likes-changed", refresh);
    return () => window.removeEventListener("chaupal-likes-changed", refresh);
  }, []);

  const viewerPubkey = secretKey ? publicKeyOf(secretKey) : null;
  const reactionManager = useRef<ReactionManager | null>(null);

  useEffect(() => {
    if (!relay) return;
    const manager = createReactionManager(relay, (event) => {
      setLikesById((current) => (current[event.id] ? current : { ...current, [event.id]: event }));
    });
    reactionManager.current = manager;
    return () => {
      reactionManager.current = null;
      manager.close();
    };
  }, [relay]);

  useEffect(() => {
    reactionManager.current?.sync(postIds, visiblePostIds);
  }, [relay, postIds, visiblePostIds]);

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
