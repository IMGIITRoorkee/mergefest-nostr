import { useEffect, useRef, useState, type MouseEvent } from "react";
import type { Event, Filter, Relay } from "nostr-tools";
import type { Handles } from "../lib/handles";
import { addPost, parseProfile, type Profile } from "../lib/posts";
import { groupThreads } from "../lib/threads";
import { shortKey } from "../lib/keys";
import { Composer } from "./Composer";
import { Post } from "./Post";

type Props = {
  relay: Relay;
  handles: Handles;
  secretKey?: Uint8Array | null;
  connected?: boolean;
};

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
function PostList({ relay, handles, tag, secretKey, connected }: Props & { tag: string }) {
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [posts, setPosts] = useState<Event[]>([]);
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const [loading, setLoading] = useState(true);

  // We have everything up to this time (in seconds), or 0 if the first load hasn't finished.
  // After a reconnect, only what came later is fetched. Feed gives each tag its own PostList,
  // so changing tag starts again from 0.
  const syncedTo = useRef(0);

  // useRelay gives us a new relay after each reconnect, so this runs again and catches up.
  useEffect(() => {
    let active = true;
    let caughtUp = false;
    let newest = syncedTo.current;

    // Kind 1 is a post and kind 0 is a profile (name, about, picture). They're asked for
    // separately so that lots of posts can't push the profiles out of the limit.
    const filter: Filter = { kinds: [1], limit: 200 };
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
        syncedTo.current = newest;
        setLoading(false);
      },
    });
    return () => {
      active = false;
      subscription.close();
    };
  }, [relay, tag]);

  function toggleThread(id: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  if (loading) return <p className="muted">Loading posts…</p>;
  if (posts.length === 0) return <p className="muted">No posts yet. Say hello!</p>;

  return (
    <section className="feed" aria-label="Posts">
      {/* Keep posts as keyed siblings so a late parent can move a post without remounting its composer. */}
      {groupThreads(posts).flatMap((rows) => {
        const rootId = rows[0].event.id;
        const expanded = !collapsed.has(rootId);
        const count = rows.length - 1;
        return rows.map(({ event, depth, parent, missing }) => {
          const author =
            parent &&
            (profiles[parent.pubkey]?.name ||
              handles.get(parent.pubkey) ||
              shortKey(parent.pubkey));
          return (
            <div
              key={event.id}
              hidden={depth > 0 && !expanded}
              className={depth ? "thread-reply" : undefined}
              style={{ marginInlineStart: Math.min(depth, 3) * 12 }}
            >
              <Post
                event={event}
                profile={profiles[event.pubkey]}
                handle={handles.get(event.pubkey)}
                context={
                  missing
                    ? "In reply to a post outside this feed"
                    : author
                      ? "↳ Replying to " + author
                      : undefined
                }
              >
                <div className="reply-actions">
                  {secretKey && (
                    <Reply
                      relay={relay}
                      connected={connected ?? relay.connected}
                      secretKey={secretKey}
                      event={event}
                      expand={() => {
                        if (!expanded) toggleThread(rootId);
                      }}
                    />
                  )}
                  {depth === 0 && count > 0 && (
                    <button
                      type="button"
                      className="link"
                      aria-expanded={expanded}
                      onClick={() => toggleThread(rootId)}
                    >
                      {expanded ? "Hide" : "Show"} {count} {count === 1 ? "reply" : "replies"}
                    </button>
                  )}
                </div>
              </Post>
            </div>
          );
        });
      })}
    </section>
  );
}

function Reply({
  event,
  expand,
  ...props
}: React.ComponentProps<typeof Composer> & { event: Event; expand: () => void }) {
  const [open, setOpen] = useState(false);
  if (open) return <Composer {...props} reply={{ parent: event, close: () => setOpen(false) }} />;
  return (
    <button
      type="button"
      className="link"
      onClick={() => {
        expand();
        setOpen(true);
      }}
    >
      Reply
    </button>
  );
}
