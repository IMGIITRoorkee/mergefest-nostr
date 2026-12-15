import { useEffect, useRef, useState } from "react";
import type { Event, Relay } from "nostr-tools";
import type { Handles } from "../lib/handles";
import { addPost, parseProfile, type Profile } from "../lib/posts";
import { Post } from "./Post";

type Props = {
  relay: Relay;
  handles: Handles;
};

// Ask again for this much of what we already have. It covers posts made in the same second as
// the last one we saw, and phones whose clocks are a little slow. Getting a post twice is
// fine, because addPost skips the ones it has.
const OVERLAP_SECONDS = 60;

// nostr-tools calls oneose by itself if the relay takes too long to send EOSE. Its usual 4.4 s
// is too soon on bad Wi-Fi: we'd think we had everything when we didn't. This is longer than
// the ping in useRelay takes to notice a dead connection.
const EOSE_TIMEOUT_MS = 60_000;

/** Every post on the relay, newest first, with new ones appearing as they arrive. */
export function Feed({ relay, handles }: Props) {
  const [posts, setPosts] = useState<Event[]>([]);
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const [loading, setLoading] = useState(true);

  // We have everything up to this time (in seconds), or 0 if the first load hasn't finished.
  // After a reconnect, only what came later is fetched.
  const syncedTo = useRef(0);

  // useRelay gives us a new relay after each reconnect, so this runs again and catches up.
  useEffect(() => {
    let active = true;
    let caughtUp = false;
    let newest = syncedTo.current;

    // Kind 1 is a post and kind 0 is a profile (name, about, picture). They're asked for
    // separately so that lots of posts can't push the profiles out of the limit.
    // Catching up has no limit of 200, so we get as many missed posts as the relay allows.
    const since = Math.max(0, syncedTo.current - OVERLAP_SECONDS);
    const filters =
      syncedTo.current === 0
        ? [{ kinds: [1], limit: 200 }, { kinds: [0] }]
        : [
            { kinds: [1], since },
            { kinds: [0], since },
          ];

    const subscription = relay.subscribe(filters, {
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
  }, [relay]);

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
    </section>
  );
}
