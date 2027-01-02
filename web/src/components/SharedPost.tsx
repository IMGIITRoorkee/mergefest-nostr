import { useEffect, useMemo, useState } from "react";
import { verifyEvent, type Event, type Relay } from "nostr-tools";
import type { Handles } from "../lib/handles";
import { NOTHING_MUTED, type Mutes } from "../lib/mutes";
import { parseProfile, type Profile } from "../lib/posts";
import { postIdFromLink } from "../lib/post-links";
import { subscribeToPosts } from "../lib/relay";
import { useLikes } from "../lib/likes";
import { Post } from "./Post";

type Props = {
  code: string;
  relay: Relay | null;
  connected: boolean;
  handles: Handles;
  secretKey: Uint8Array | null;
  backHref: string;
  mutes?: Mutes;
};

type Result = { relay: Relay; post: Event | null };
type AuthorProfile = { relay: Relay; pubkey: string; profile: Profile };

export function SharedPost({
  code,
  relay,
  connected,
  handles,
  secretKey,
  backHref,
  mutes = NOTHING_MUTED,
}: Props) {
  const postId = postIdFromLink(code);
  const [result, setResult] = useState<Result | null>(null);
  const [authorProfile, setAuthorProfile] = useState<AuthorProfile | null>(null);
  const [showMuted, setShowMuted] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!postId || !relay || !connected) return;
    let found = false;
    return subscribeToPosts(relay, [{ ids: [postId], kinds: [1], limit: 1 }], {
      onevent(event) {
        if (event.id !== postId || event.kind !== 1 || !verifyEvent(event)) return;
        found = true;
        setResult({ relay, post: event });
      },
      oneose() {
        if (!found) setResult({ relay, post: null });
      },
      ontimeout() {
        setAttempt((n) => n + 1);
      },
    });
  }, [postId, relay, connected, attempt]);

  // The decoded author is a hint. Look up the key on the signed note itself.
  const post = result?.relay === relay && connected ? result.post : undefined;
  const pubkey = post?.pubkey;
  useEffect(() => {
    if (!relay || !pubkey || !connected) return;
    return subscribeToPosts(relay, [{ kinds: [0], authors: [pubkey], limit: 1 }], {
      onevent(event) {
        if (event.kind !== 0 || event.pubkey !== pubkey || !verifyEvent(event)) return;
        const profile = parseProfile(event);
        if (!profile) return;
        setAuthorProfile((previous) => {
          if (
            previous?.relay === relay &&
            previous.pubkey === pubkey &&
            previous.profile.createdAt >= profile.createdAt
          )
            return previous;
          return { relay, pubkey, profile };
        });
      },
      oneose() {},
      ontimeout() {},
    });
  }, [relay, pubkey, connected]);

  const reactionPostId = post?.id;
  const reactionPostIds = useMemo(() => (reactionPostId ? [reactionPostId] : []), [reactionPostId]);
  const { likesFor, toggleLike } = useLikes(relay, reactionPostIds, secretKey);
  const profile =
    authorProfile?.relay === relay && authorProfile.pubkey === pubkey
      ? authorProfile.profile
      : undefined;

  return (
    <section aria-label="Shared post">
      <div className="tag-header">
        <a href={backHref} className="hashtag" data-post-route>
          ← Back to feed
        </a>
      </div>
      {!postId ? (
        <p className="error" role="status">
          This link is broken.
        </p>
      ) : post === undefined ? (
        <p className="muted" role="status">
          Still loading…
        </p>
      ) : post === null ? (
        <p className="muted" role="status">
          This post isn't on the relay.
        </p>
      ) : mutes.hides(post) && !showMuted ? (
        <p className="muted" role="status">
          You muted this person or a word in this post.{" "}
          <button type="button" className="link" onClick={() => setShowMuted(true)}>
            Show it anyway
          </button>
        </p>
      ) : (
        <div className="feed">
          <div>
            <Post
              handles={handles}
              event={post}
              profile={profile}
              handle={handles.get(post.pubkey)}
              relayUrl={relay?.url}
              {...likesFor(post)}
              canLike={Boolean(secretKey) && connected}
              onLike={toggleLike}
            />
          </div>
        </div>
      )}
    </section>
  );
}
