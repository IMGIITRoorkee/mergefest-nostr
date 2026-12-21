import { useMemo, useState } from "react";
import type { Event } from "nostr-tools";
import type { Handles } from "../lib/handles";
import { useOutboxFeed } from "../lib/outbox";
import type { RelayPool } from "../lib/pool";
import { Post } from "./Post";
import { RelayStatus } from "./RelayStatus";
type Props = {
  pool: RelayPool;
  ourUrl: string;
  pubkey: string;
  readRelays: string[];
  trusted: string[];
  onAllow: (url: string) => void;
  handles: Handles;
  onRetry?: (event: Event, urls: string[]) => void;
  followListEvent: Event | null;
  followListLoaded?: boolean;
  onToggleFollow?: (pubkey: string) => Promise<void> | void;
};
export function followsOf(event: Event | null): string[] {
  if (!event) return [];
  const keys = event.tags
    .filter((tag) => tag[0] === "p" && /^[0-9a-f]{64}$/.test(tag[1] ?? ""))
    .map((tag) => tag[1]);
  return [...new Set(keys)];
}
export function hostOf(url: string): string {
  return url.replace(/^wss?:\/\//, "").replace(/\/$/, "");
}
export function FollowingFeed(props: Props) {
  const {
    pool,
    ourUrl,
    pubkey,
    readRelays,
    trusted,
    onAllow,
    handles,
    onRetry,
    followListEvent,
    followListLoaded = true,
    onToggleFollow,
  } = props;
  const lookIn = useMemo(() => [...new Set([ourUrl, ...readRelays])], [ourUrl, readRelays]);
  const follows = useMemo(() => followsOf(followListEvent), [followListEvent]);
  const isFollowListReady = followListLoaded || Boolean(followListEvent);
  const { items, profiles, seenOn, loaded, untrusted } = useOutboxFeed(follows, {
    pool,
    ourUrl,
    lookIn,
    trusted,
  });
  const [notNow, setNotNow] = useState<string[]>([]);
  const asks = [...untrusted].filter(([url]) => !notNow.includes(url));
  if (!isFollowListReady) return <p className="muted">Loading who you follow…</p>;
  if (follows.length === 0) {
    return <p className="muted">You don't follow anyone yet, so there's nothing here.</p>;
  }
  return (
    <>
      {asks.map(([url, people]) => (
        <div key={url} className="relay-ask" role="group" aria-label={`Relay ${hostOf(url)}`}>
          <p>
            {people.length === 1 ? "1 person" : `${people.length} people`} you follow{" "}
            {people.length === 1 ? "posts" : "post"} on <code>{hostOf(url)}</code>, a relay you
            haven't added. Load their posts from there? That relay will see your IP address and
            whose posts you ask for.
          </p>
          <div className="relay-ask-actions">
            <button type="button" onClick={() => onAllow(url)}>
              Allow
            </button>
            <button type="button" className="link" onClick={() => setNotNow([...notNow, url])}>
              Not now
            </button>
          </div>
        </div>
      ))}
      {!loaded && items.length === 0 ? (
        <p className="muted">Loading posts…</p>
      ) : items.length === 0 ? (
        <p className="muted">No posts from people you follow yet.</p>
      ) : (
        <section className="feed" aria-label="Following">
          {items.map((event) => {
            const relays = seenOn[event.id] ?? [];
            const elsewhere = relays.length > 0 && !relays.some((url) => pool.isMain(url));
            return (
              <Post
                key={event.id}
                event={event}
                profile={profiles[event.pubkey]}
                handle={handles.get(event.pubkey)}
                canFollow={Boolean(onToggleFollow && event.pubkey !== pubkey)}
                isFollowing={follows.includes(event.pubkey)}
                onToggleFollow={onToggleFollow}
              >
                {elsewhere && (
                  <small className="post-via">via {relays.map(hostOf).join(", ")}</small>
                )}
                {event.pubkey === pubkey && <RelayStatus event={event} onRetry={onRetry} />}
              </Post>
            );
          })}
        </section>
      )}
    </>
  );
}
