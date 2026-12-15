import { useEffect, useState } from "react";
import type { Event, Relay } from "nostr-tools";
import type { Handles } from "../lib/handles";
import { publicKeyOf } from "../lib/keys";
import { addPost, buildLikeEvent, countLikes, parseProfile, type Profile } from "../lib/posts";
import { Post } from "./Post";

const POST_KIND = 1;
const PROFILE_KIND = 0;
const REACTION_KIND = 7;

type Props = {
  relay: Relay;
  handles: Handles;
  secretKey?: Uint8Array | null;
};

/** Every post on the relay, newest first, with new ones appearing as they arrive. */
export function Feed({ relay, handles, secretKey }: Props) {
  const [posts, setPosts] = useState<Event[]>([]);
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const [likesById, setLikesById] = useState<Record<string, Event>>({});
  const [hiddenLikes, setHiddenLikes] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);

  const viewerPubkey = secretKey ? publicKeyOf(secretKey) : null;

  useEffect(() => {
    // Kind 1 is a post, kind 0 is a profile, and kind 7 is a NIP-25 reaction.
    const subscription = relay.subscribe(
      [
        { kinds: [POST_KIND], limit: 200 },
        { kinds: [PROFILE_KIND] },
        { kinds: [REACTION_KIND], limit: 1000 },
      ],
      {
        onevent(event) {
          if (event.kind === PROFILE_KIND) {
            const profile = parseProfile(event);
            if (!profile) return;
            // Only keep the newest profile for each key.
            setProfiles((current) => {
              const old = current[event.pubkey];
              if (old && old.createdAt >= profile.createdAt) return current;
              return { ...current, [event.pubkey]: profile };
            });
          } else if (event.kind === REACTION_KIND) {
            setLikesById((current) =>
              current[event.id] ? current : { ...current, [event.id]: event },
            );
          } else {
            setPosts((current) => addPost(current, event));
          }
        },
        oneose() {
          setLoading(false);
        },
      },
    );
    return () => subscription.close();
  }, [relay]);

  async function toggleLike(post: Event) {
    if (!secretKey || !viewerPubkey) return;
    const allLikes = Object.values(likesById);
    const { likedByMe } = countLikes(allLikes, post.id, viewerPubkey);
    const isHidden = Boolean(hiddenLikes[post.id]);

    // If already liked on relay and visible, hide it locally until #5 (kind 5 deletion) lands.
    if (likedByMe && !isHidden) {
      setHiddenLikes((current) => ({ ...current, [post.id]: true }));
      return;
    }

    // If previously hidden, unhide without publishing a duplicate kind 7 event.
    if (likedByMe && isHidden) {
      setHiddenLikes((current) => {
        const next = { ...current };
        delete next[post.id];
        return next;
      });
      return;
    }

    const likeEvent = buildLikeEvent(post, secretKey);
    await relay.publish(likeEvent);
    setLikesById((current) =>
      current[likeEvent.id] ? current : { ...current, [likeEvent.id]: likeEvent },
    );
  }

  if (loading) return <p className="muted">Loading posts…</p>;
  if (posts.length === 0) return <p className="muted">No posts yet. Say hello!</p>;

  const allLikes = Object.values(likesById);

  return (
    <section className="feed" aria-label="Posts">
      {posts.map((event) => {
        const raw = countLikes(allLikes, event.id, viewerPubkey);
        const hidden = Boolean(hiddenLikes[event.id]);
        const likedByMe = raw.likedByMe && !hidden;
        const count = hidden && raw.likedByMe ? Math.max(0, raw.count - 1) : raw.count;
        return (
          <Post
            key={event.id}
            event={event}
            profile={profiles[event.pubkey]}
            handle={handles.get(event.pubkey)}
            likeCount={count}
            likedByMe={likedByMe}
            canLike={Boolean(secretKey)}
            onLike={toggleLike}
          />
        );
      })}
    </section>
  );
}
