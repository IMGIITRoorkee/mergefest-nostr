import { useEffect, useState, type MouseEvent } from "react";
import type { Event, Filter, Relay } from "nostr-tools";
import type { Handles } from "../lib/handles";
import { addPost, parseProfile, type Profile } from "../lib/posts";
import { Report } from "./Report";
import { Post } from "./Post";

type Props = {
  relay: Relay;
  handles: Handles;
  secretKey?: Uint8Array | null;
};

function currentTag() {
  return new URLSearchParams(window.location.search).get("tag")?.trim().toLowerCase() ?? "";
}

export function Feed(props: Props) {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const changes = new EventSource("/api/visibility");
    changes.onmessage = () => setRevision((value) => value + 1);
    return () => changes.close();
  }, []);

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
      <PostList key={revision + ":" + tag} {...props} tag={tag} />
    </div>
  );
}

/** Matching posts, newest first, with new ones appearing as they arrive. */
function PostList({ relay, handles, tag, secretKey }: Props & { tag: string }) {
  const [posts, setPosts] = useState<Event[]>([]);
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // Kind 1 is a post and kind 0 is a profile (name, about, picture). They're asked for
    // separately so that lots of posts can't push the profiles out of the limit.
    const filter: Filter = { kinds: [1], limit: 200 };
    if (tag) filter["#t"] = [tag];
    const subscription = relay.subscribe([filter, { kinds: [0] }], {
      onevent(event) {
        if (event.kind === 0) {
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

  if (loading) return <p className="muted">Loading posts…</p>;
  if (posts.length === 0) return <p className="muted">No posts yet. Say hello!</p>;

  return (
    <section className="feed" aria-label="Posts">
      {posts.map((event) => (
        <Post
          key={event.id}
          event={event}
          profile={profiles[event.pubkey]}
          handle={handles.get(event.pubkey)}
        >
          {secretKey && <Report post={event} relay={relay} secretKey={secretKey} />}
        </Post>
      ))}
    </section>
  );
}
