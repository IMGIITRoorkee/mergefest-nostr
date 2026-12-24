import { useMemo, useState } from "react";
import type { Event } from "nostr-tools";
import { expiresAt, expiryLabel, isExpired, useExpiryClock } from "../lib/expiry";
import type { Handles } from "../lib/handles";
import { useOutboxFeed } from "../lib/outbox";
import { NOTHING_MUTED, type Mutes } from "../lib/mutes";
import type { RelayPool } from "../lib/pool";
import { Post } from "./Post";
import { RelayStatus } from "./RelayStatus";

type Props = {
  pool: RelayPool;
  ourUrl: string;
  pubkey: string;
  /** Your read relays, where we look for your follow list and other people's relay lists. */
  readRelays: string[];
  /** Relays in your list plus the ones you allowed: the only ones used without asking. */
  trusted: string[];
  onAllow: (url: string) => void;
  handles: Handles;
  onRetry?: (event: Event, urls: string[]) => void;
  followListEvent?: Event | null;
  followListLoaded?: boolean;
  onToggleFollow?: (pubkey: string) => Promise<void> | void;
  mutes?: Mutes;
  onMute?: (pubkey: string, name: string) => Promise<void>;
};

/** The public keys in a NIP-02 follow list (kind 3). */
export function followsOf(event: Event | null): string[] {
  if (!event) return [];
  const keys = event.tags
    .filter((tag) => tag[0] === "p" && /^[0-9a-f]{64}$/.test(tag[1] ?? ""))
    .map((tag) => tag[1]);
  return [...new Set(keys)];
}

export function hostOf(url: string) {
  return url.replace(/^wss?:\/\//, "").replace(/\/$/, "");
}

/**
 * Posts from the people you follow, read from their own write relays (the outbox model).
 * The campus feed stays on our relay; this one can reach other relays.
 */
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
    followListEvent = null,
    followListLoaded = true,
    onToggleFollow,
    mutes = NOTHING_MUTED,
    onMute,
  } = props;
  const lookIn = useMemo(() => [...new Set([ourUrl, ...readRelays])], [ourUrl, readRelays]);
  const follows = useMemo(() => followsOf(followListEvent), [followListEvent]);
  const followsLoaded = followListLoaded || Boolean(followListEvent);

  const {
    items: all,
    profiles,
    seenOn,
    loaded,
    untrusted,
  } = useOutboxFeed(follows, {
    pool,
    ourUrl,
    lookIn,
    trusted,
  });
  const now = useExpiryClock(all);
  const current = all.filter((event) => !isExpired(event, now));
  const items = current.filter((event) => !mutes.hides(event));
  const [notNow, setNotNow] = useState<string[]>([]);
  const asks = [...untrusted].filter(([url]) => !notNow.includes(url));

  if (!followsLoaded) return <p className="muted">Loading who you follow…</p>;
  if (follows.length === 0)
    return <p className="muted">You don't follow anyone yet, so there's nothing here.</p>;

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
        <p className="muted">
          {current.length > 0
            ? "You've muted everything here."
            : "No posts from people you follow yet."}
        </p>
      ) : (
        <section className="feed" aria-label="Following">
          {items.map((event) => {
            const relays = seenOn[event.id] ?? [];
            // Posts not on our relay haven't been through our moderation: say where they're from.
            const elsewhere = relays.length > 0 && !relays.some((url) => pool.isMain(url));
            const expiry = expiresAt(event);
            return (
              <Post
                key={event.id}
                event={event}
                relayUrl={relays.find((url) => pool.isMain(url))}
                expiry={expiry === null ? undefined : expiryLabel(expiry, now)}
                profile={profiles[event.pubkey]}
                handle={handles.get(event.pubkey)}
                canFollow={Boolean(onToggleFollow && event.pubkey !== pubkey)}
                isFollowing={follows.includes(event.pubkey)}
                onToggleFollow={onToggleFollow}
                onMute={event.pubkey === pubkey ? undefined : onMute}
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
