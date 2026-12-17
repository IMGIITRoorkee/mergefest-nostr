import { useEffect, useMemo, useState } from "react";
import type { Event } from "nostr-tools";
import { upsertFeedItem } from "../lib/events";
import type { Handles } from "../lib/handles";
import type { RelayPool } from "../lib/pool";
import { parseProfile, type Profile } from "../lib/posts";
import {
  RELAY_LIST_KIND,
  newer,
  parseRelayList,
  planOutbox,
  writeRelays,
  type Need,
} from "../lib/relayList";
import { Post } from "./Post";
import { RelayStatus } from "./RelayStatus";

type Props = {
  pool: RelayPool;
  ourUrl: string;
  pubkey: string;
  /** Your read relays, where we look for your follow list and other people's relay lists. */
  readRelays: string[];
  handles: Handles;
  onRetry?: (event: Event, urls: string[]) => void;
};

/** The public keys in a NIP-02 follow list (kind 3). */
export function followsOf(event: Event | null): string[] {
  if (!event) return [];
  const keys = event.tags
    .filter((tag) => tag[0] === "p" && /^[0-9a-f]{64}$/.test(tag[1] ?? ""))
    .map((tag) => tag[1]);
  return [...new Set(keys)];
}

function hostOf(url: string) {
  return url.replace(/^wss?:\/\//, "").replace(/\/$/, "");
}

/**
 * Posts from the people you follow, read from their own write relays (the outbox model).
 * The campus feed stays on our relay; this one can reach other relays.
 */
export function FollowingFeed({ pool, ourUrl, pubkey, readRelays, handles, onRetry }: Props) {
  const lookIn = useMemo(() => [...new Set([ourUrl, ...readRelays])], [ourUrl, readRelays]);
  const lookInKey = lookIn.join(" ");

  // 1. Your follow list.
  const [followList, setFollowList] = useState<Event | null>(null);
  const [followsLoaded, setFollowsLoaded] = useState(false);
  useEffect(() => {
    let waiting = lookIn.length;
    const subs = lookIn.map((url) =>
      pool.subscribe(url, [{ kinds: [3], authors: [pubkey] }], {
        onevent: (event) => {
          if (event.kind === 3 && event.pubkey === pubkey) setFollowList((c) => newer(c, event));
        },
        oneose: () => {
          waiting -= 1;
          if (waiting === 0) setFollowsLoaded(true);
        },
      }),
    );
    return () => subs.forEach((sub) => sub.close());
    // lookInKey stands for lookIn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pool, pubkey, lookInKey]);
  const follows = useMemo(() => followsOf(followList), [followList]);
  const followsKey = follows.join(",");

  // 2. Their relay lists.
  const [lists, setLists] = useState<Record<string, Event>>({});
  // The follow list these relay lists were loaded for, so a change starts loading again.
  const [listsLoadedFor, setListsLoadedFor] = useState<string | null>(null);
  const listsLoaded = listsLoadedFor === followsKey;
  useEffect(() => {
    if (follows.length === 0) return;
    let waiting = lookIn.length;
    const subs = lookIn.map((url) =>
      pool.subscribe(url, [{ kinds: [RELAY_LIST_KIND], authors: follows }], {
        onevent: (event) => {
          if (event.kind !== RELAY_LIST_KIND || !follows.includes(event.pubkey)) return;
          setLists((current) => {
            const kept = newer(current[event.pubkey], event);
            return kept === current[event.pubkey] ? current : { ...current, [event.pubkey]: kept };
          });
        },
        oneose: () => {
          waiting -= 1;
          if (waiting === 0) setListsLoadedFor(followsKey);
        },
      }),
    );
    return () => subs.forEach((sub) => sub.close());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pool, followsKey, lookInKey]);

  // 3. Which relay to ask for whom.
  const plan = useMemo(() => {
    if (!listsLoaded) return new Map<string, string[]>();
    const needs: Need[] = follows.map((key) => ({
      pubkey: key,
      writeRelays: lists[key] ? writeRelays(parseRelayList(lists[key])) : [],
    }));
    return planOutbox(needs, ourUrl);
  }, [follows, lists, listsLoaded, ourUrl]);
  const planKey = JSON.stringify([...plan]);

  // 4. Their posts, one subscription per relay. The same post from several relays is one post.
  const [items, setItems] = useState<Event[]>([]);
  const [seenOn, setSeenOn] = useState<Record<string, string[]>>({});
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const [postsLoaded, setPostsLoaded] = useState(false);
  useEffect(() => {
    if (plan.size === 0) return;
    const subs = [...plan].map(([url, authors]) =>
      pool.subscribe(
        url,
        [
          { kinds: [1], authors, limit: 200 },
          { kinds: [0], authors },
        ],
        {
          onevent: (event) => {
            // A relay may send things we didn't ask for; only keep what we asked it for.
            if (!authors.includes(event.pubkey)) return;
            if (event.kind === 0) {
              const profile = parseProfile(event);
              if (!profile) return;
              setProfiles((current) => {
                const old = current[event.pubkey];
                if (old && old.createdAt >= profile.createdAt) return current;
                return { ...current, [event.pubkey]: profile };
              });
              return;
            }
            if (event.kind !== 1) return;
            setItems((current) => upsertFeedItem(current, event));
            setSeenOn((current) => {
              const old = current[event.id] ?? [];
              return old.includes(url) ? current : { ...current, [event.id]: [...old, url] };
            });
          },
          oneose: () => setPostsLoaded(true),
        },
      ),
    );
    return () => subs.forEach((sub) => sub.close());
    // planKey stands for plan.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pool, planKey]);

  if (!followsLoaded) return <p className="muted">Loading who you follow…</p>;
  if (follows.length === 0)
    return <p className="muted">You don't follow anyone yet, so there's nothing here.</p>;
  if (!postsLoaded && items.length === 0) return <p className="muted">Loading posts…</p>;
  if (items.length === 0) return <p className="muted">No posts from people you follow yet.</p>;

  return (
    <section className="feed" aria-label="Following">
      {items.map((event) => {
        const relays = seenOn[event.id] ?? [];
        // Posts not on our relay haven't been through our moderation, so say where they're from.
        const elsewhere = !relays.some((url) => pool.isMain(url));
        return (
          <Post
            key={event.id}
            event={event}
            profile={profiles[event.pubkey]}
            handle={handles.get(event.pubkey)}
          >
            {elsewhere && relays.length > 0 && (
              <small className="post-via">via {relays.map(hostOf).join(", ")}</small>
            )}
            {event.pubkey === pubkey && <RelayStatus event={event} onRetry={onRetry} />}
          </Post>
        );
      })}
    </section>
  );
}
