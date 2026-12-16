import { useEffect, useRef, useState, type MouseEvent } from "react";
import type { Event, Filter, Relay } from "nostr-tools";
import type { Handles } from "../lib/handles";
import { addPost, parseProfile, type Profile } from "../lib/posts";
import { Post } from "./Post";

type Props = {
  relay: Relay;
  handles: Handles;
};

const PAGE_SIZE = 200;

// Ask again for this much of what we already have. It covers posts made in the same second as
// the last one we saw, and phones whose clocks are a little slow. Getting a post twice is
// fine, because addPost skips the ones it has.
const OVERLAP_SECONDS = 60;

// nostr-tools calls oneose by itself if the relay takes too long to send EOSE. Its usual 4.4 s
// is too soon on bad Wi-Fi: we'd think we had everything when we didn't. This is longer than
// the ping in useRelay takes to notice a dead connection.
const EOSE_TIMEOUT_MS = 60_000;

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
function PostList({ relay, handles, tag }: Props & { tag: string }) {
  const [posts, setPosts] = useState<Event[]>([]);
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const [loading, setLoading] = useState(true);
  const [until, setUntil] = useState<number | null>(null);
  const [paging, setPaging] = useState<"idle" | "loading" | "error">("idle");
  const loadButton = useRef<HTMLButtonElement>(null);

  // We have everything up to this time (in seconds), or 0 if the first load hasn't finished.
  // After a reconnect, only what came later is fetched. Feed gives each tag its own PostList,
  // so changing tag starts again from 0.
  const syncedTo = useRef(0);

  // useRelay gives us a new relay after each reconnect, so this runs again and catches up.
  useEffect(() => {
    let active = true;
    let caughtUp = false;
    let newest = syncedTo.current;
    let oldest = Infinity;
    let count = 0;

    // Kind 1 is a post and kind 0 is a profile (name, about, picture). They're asked for
    // separately so that lots of posts can't push the profiles out of the limit.
    const filter: Filter = { kinds: [1], limit: PAGE_SIZE };
    const profileFilter: Filter = { kinds: [0] };
    if (tag) filter["#t"] = [tag];
    if (syncedTo.current > 0) {
      // Catching up has no limit of 200, so we get as many missed posts as the relay allows.
      const since = Math.max(0, syncedTo.current - OVERLAP_SECONDS);
      filter.since = since;
      profileFilter.since = since;
      delete filter.limit;
    }

    const subscription = relay.subscribe([filter, profileFilter], {
      eoseTimeout: EOSE_TIMEOUT_MS,
      onevent(event) {
        // The relay accepts posts dated up to 15 minutes ahead. Using such a date as it is
        // would skip everything posted between now and then, so never go past the present.
        const now = Math.floor(Date.now() / 1000);
        newest = Math.max(newest, Math.min(event.created_at, now));
        if (caughtUp) syncedTo.current = newest;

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
          if (!caughtUp) {
            count++;
            oldest = Math.min(oldest, event.created_at);
          }
          setPosts((current) => addPost(current, event));
        }
      },
      oneose() {
        // The timeout above can still fire after the connection or this subscription is gone.
        if (!active || !relay.connected) return;
        // EOSE means all the saved posts have been sent. They come newest first, so if we
        // moved syncedTo before this and the connection dropped, we'd never ask for the
        // older ones.
        caughtUp = true;
        if (filter.since === undefined && count === PAGE_SIZE) setUntil(oldest);
        syncedTo.current = newest;
        setLoading(false);
      },
    });
    return () => {
      active = false;
      subscription.close();
    };
  }, [relay, tag]);

  useEffect(() => {
    const button = loadButton.current;
    if (!button || paging !== "idle" || !window.IntersectionObserver) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) setPaging("loading");
      },
      { rootMargin: "0px 0px 300px" },
    );
    observer.observe(button);
    return () => observer.disconnect();
  }, [until, paging]);

  useEffect(() => {
    if (until === null || paging !== "loading" || !relay.connected) return;

    // Fetch the entire boundary second separately so ties cannot fill the older page.
    const filter: Filter = { kinds: [1], until };
    if (tag) filter["#t"] = [tag];
    const filters: Filter[] = [{ ...filter, since: until }];
    if (until > 0) filters.push({ ...filter, until: until - 1, limit: PAGE_SIZE });

    let active = true;
    const page: Event[] = [];
    const subscription = relay.subscribe(filters, {
      eoseTimeout: EOSE_TIMEOUT_MS,
      onevent(event) {
        page.push(event);
      },
      oneose() {
        if (!active || !relay.connected) return;
        const older = page.filter((event) => event.created_at < until);
        setPosts((current) => {
          const byId = new Map(current.map((post) => [post.id, post]));
          for (const post of page) byId.set(post.id, post);
          return [...byId.values()].sort((a, b) => b.created_at - a.created_at);
        });
        setUntil(older.length === PAGE_SIZE ? Math.min(...older.map((p) => p.created_at)) : null);
        setPaging("idle");
      },
      onclose() {
        if (active && relay.connected) setPaging("error");
      },
    });
    return () => {
      active = false;
      subscription.close();
    };
  }, [relay, tag, until, paging]);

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
        />
      ))}
      {until !== null && (
        <button
          ref={loadButton}
          className="load-older"
          type="button"
          disabled={paging === "loading" || !relay.connected}
          onClick={() => setPaging("loading")}
        >
          {paging === "loading"
            ? "Loading older posts…"
            : paging === "error"
              ? "Retry loading older posts"
              : "Load older posts"}
        </button>
      )}
    </section>
  );
}
