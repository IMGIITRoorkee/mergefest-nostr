import { useEffect, useState, type MouseEvent } from "react";
import type { Event, Filter, Relay } from "nostr-tools";
import type { Handles } from "../lib/handles";
import { publicKeyOf } from "../lib/keys";
import { addPost, buildLikeEvent, countLikes, parseProfile, type Profile } from "../lib/posts";
import { Post } from "./Post";

const POST_KIND = 1;
const PROFILE_KIND = 0;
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

type Props = {
  relay: Relay;
  handles: Handles;
  secretKey?: Uint8Array | null;
};

function currentTag() {
  return new URLSearchParams(window.location.search).get("tag")?.trim().toLowerCase() ?? "";
}

export function Feed(props: Props) {
  const [tag, setTag] = useState(currentTag);

  useEffect(() => {
    const update = () => setTag(currentTag());
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);

  function navigate(event: MouseEvent) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
      return;
    const link = event.target;
    if (!(link instanceof HTMLAnchorElement) || !link.classList.contains("hashtag")) return;
    event.preventDefault();
    if (link.href === window.location.href) return;
    window.history.pushState(null, "", link.href);
    setTag(currentTag());
  }

  return (
    <div onClick={navigate}>
      {tag && (
        <div className="tag-header">
          <h2>#{tag}</h2>
          <a className="hashtag" href={window.location.pathname}>
            All posts
          </a>
        </div>
      )}
      <PostList key={tag} {...props} tag={tag} />
    </div>
  );
}

/** Matching posts, newest first, with new ones appearing as they arrive. */
function PostList({ relay, handles, secretKey, tag }: Props & { tag: string }) {
  const [posts, setPosts] = useState<Event[]>([]);
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const [likesById, setLikesById] = useState<Record<string, Event>>({});
  const [hiddenLikes, setHiddenLikes] = useState<Set<string>>(readHiddenLikes);
  const [loading, setLoading] = useState(true);

  const viewerPubkey = secretKey ? publicKeyOf(secretKey) : null;

  useEffect(() => {
    // Kind 1 is a post and kind 0 is a profile (name, about, picture). They're asked for
    // separately so that lots of posts can't push the profiles out of the limit.
    const filter: Filter = { kinds: [POST_KIND], limit: 200 };
    if (tag) filter["#t"] = [tag];
    const subscription = relay.subscribe([filter, { kinds: [PROFILE_KIND] }], {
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
        } else {
          setPosts((current) => addPost(current, event));
        }
      },
      oneose() {
        setLoading(false);
      },
    });
    return () => subscription.close();
  }, [relay, tag]);

  const postIdsKey = posts.map((p) => p.id).join(",");

  useEffect(() => {
    if (!postIdsKey) return;
    const ids = postIdsKey.split(",");
    const subs: Array<{ close: () => void }> = [];
    let closed = false;

    function subscribePostLikes(postId: string, until?: number) {
      if (closed) return;
      const batch: Event[] = [];
      const filter =
        until === undefined
          ? { kinds: [REACTION_KIND], "#e": [postId], limit: RELAY_PAGE_LIMIT }
          : { kinds: [REACTION_KIND], "#e": [postId], until, limit: RELAY_PAGE_LIMIT };

      const sub = relay.subscribe([filter], {
        onevent(event) {
          if (event.kind !== REACTION_KIND) return;
          batch.push(event);
          setLikesById((current) =>
            current[event.id] ? current : { ...current, [event.id]: event },
          );
        },
        oneose() {
          if (closed || batch.length < RELAY_PAGE_LIMIT) return;
          const oldest = batch.reduce((min, e) => Math.min(min, e.created_at), Infinity);
          if (until !== undefined) sub.close();
          if (Number.isFinite(oldest) && (until === undefined || oldest < until)) {
            subscribePostLikes(postId, oldest);
          }
        },
      });
      subs.push(sub);
    }

    for (const id of ids) {
      subscribePostLikes(id);
    }

    return () => {
      closed = true;
      for (const sub of subs) sub.close();
    };
  }, [relay, postIdsKey]);

  function setHidden(key: string, hide: boolean) {
    setHiddenLikes((prev) => {
      const next = new Set(prev);
      if (hide) next.add(key);
      else next.delete(key);
      localStorage.setItem(HIDDEN_LIKES_KEY, JSON.stringify([...next]));
      return next;
    });
  }

  async function toggleLike(post: Event) {
    if (!secretKey || !viewerPubkey) return;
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

  if (loading) return <p className="muted">Loading posts…</p>;
  if (posts.length === 0) return <p className="muted">No posts yet. Say hello!</p>;

  const allLikes = Object.values(likesById);

  return (
    <section className="feed" aria-label="Posts">
      {posts.map((event) => {
        const raw = countLikes(allLikes, event.id, viewerPubkey);
        const hidden = Boolean(viewerPubkey && hiddenLikes.has(`${viewerPubkey}:${event.id}`));
        const likedByMe = raw.likedByMe && !hidden;
        const count = hidden && raw.likedByMe ? Math.max(0, raw.count - 1) : raw.count;
        return (
          <Post
            key={`${event.id}:${viewerPubkey ?? ""}`}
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
