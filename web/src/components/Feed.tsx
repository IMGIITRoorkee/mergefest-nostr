import { useEffect, useReducer, useRef, useState, type MouseEvent } from "react";
import type { Event, Filter, Relay } from "nostr-tools";
import {
  CALENDAR_KINDS,
  isCalendarKind,
  parseCalendarEvent,
  upsertFeedItem,
  type CalendarEvent,
} from "../lib/events";
import type { Handles } from "../lib/handles";
import { groupThreads } from "../lib/threads";
import { publicKeyOf, shortKey } from "../lib/keys";
import { buildLikeEvent, countLikes, parseProfile, type Profile } from "../lib/posts";
import { Composer } from "./Composer";
import { EventCard } from "./EventCard";
import { Report } from "./Report";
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
  currentPubkey?: string | null;
  canCreateEvents?: boolean;
  onEditEvent?: (event: CalendarEvent) => void;
  secretKey?: Uint8Array | null;
  connected?: boolean;
};

// Ask again for this much of what we already have. It covers posts made in the same second as
// the last one we saw, and phones whose clocks are a little slow. Getting a post twice is
// fine, because upsertFeedItem skips the ones it has.
const OVERLAP_SECONDS = 60;

// nostr-tools calls oneose by itself if the relay takes too long to send EOSE. Its usual 4.4 s
// is too soon on bad Wi-Fi: we'd think we had everything when we didn't. This is longer than
// the ping in useRelay takes to notice a dead connection.
const EOSE_TIMEOUT_MS = 60_000;

function currentTag() {
  return new URLSearchParams(window.location.search).get("tag")?.trim().toLowerCase() ?? "";
}

export function Feed(props: Props) {
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);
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
      <PostList key={revision + ":" + tag} {...props} tag={tag} refresh={refresh} />
    </div>
  );
}

/** Matching posts and campus events, newest first, with new ones appearing as they arrive. */
function PostList({
  relay,
  handles,
  currentPubkey,
  canCreateEvents,
  onEditEvent,
  secretKey,
  connected,
  tag,
  refresh,
}: Props & { tag: string; refresh: () => void }) {
  const [items, setItems] = useState<Event[]>([]);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const [likesById, setLikesById] = useState<Record<string, Event>>({});
  const [hiddenLikes, setHiddenLikes] = useState<Set<string>>(readHiddenLikes);
  const [loading, setLoading] = useState(true);

  const viewerPubkey = secretKey ? publicKeyOf(secretKey) : null;

  // We have everything up to this time (in seconds), or 0 if the first load hasn't finished.
  // After a reconnect, only what came later is fetched. Feed gives each tag its own PostList,
  // so changing tag starts again from 0.
  const syncedTo = useRef(0);
  const visibility = useRef<string | null>(null);

  // Track which post IDs already have an active reaction subscription on this relay so
  // arriving posts only subscribe for new IDs without reopening existing subscriptions.
  const subscribedLikeIds = useRef<Set<string>>(new Set());
  const likeSubs = useRef<Array<{ close: () => void }>>([]);
  const likesClosed = useRef(false);

  // useRelay gives us a new relay after each reconnect, so this runs again and catches up.
  useEffect(() => {
    let active = true;
    let caughtUp = false;
    let newest = syncedTo.current;

    // Kind 1 is a post, kinds 31922/31923 are NIP-52 calendar events, and kind 0 is a profile.
    // Profiles are asked for separately so lots of posts can't push them out of the limit.
    const filter: Filter = { kinds: [POST_KIND, ...CALENDAR_KINDS], limit: 200 };
    const profileFilter: Filter = { kinds: [PROFILE_KIND] };
    if (tag) filter["#t"] = [tag];
    if (syncedTo.current > 0) {
      // Catching up has no limit of 200, so we get as many missed posts as the relay allows.
      const since = Math.max(0, syncedTo.current - OVERLAP_SECONDS);
      filter.since = since;
      profileFilter.since = since;
      delete filter.limit;
    }

    const subscription = relay.subscribe([filter, profileFilter], {
      label: "chaupal-feed",
      eoseTimeout: EOSE_TIMEOUT_MS,
      onevent(event) {
        // The relay accepts posts dated up to 15 minutes ahead. Using such a date as it is
        // would skip everything posted between now and then, so never go past the present.
        const now = Math.floor(Date.now() / 1000);
        newest = Math.max(newest, Math.min(event.created_at, now));
        if (caughtUp) syncedTo.current = newest;

        if (event.kind === PROFILE_KIND) {
          const profile = parseProfile(event);
          if (!profile) return;
          setProfiles((current) => {
            const old = current[event.pubkey];
            if (old && old.createdAt >= profile.createdAt) return current;
            return { ...current, [event.pubkey]: profile };
          });
        } else {
          // Skip calendar events whose start/end tags are missing, broken, or out of range.
          if (isCalendarKind(event.kind) && !parseCalendarEvent(event)) return;
          setItems((current) => upsertFeedItem(current, event));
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
    // The relay sends the current version on subscribe and after each hide or unhide.
    // An unchanged version keeps the normal incremental catch-up on reconnect.
    subscription.oncustom = ([kind, , version]) => {
      if (!active || kind !== "VISIBILITY" || !version) return;
      if (visibility.current !== null && visibility.current !== version) refresh();
      visibility.current = version;
    };
    return () => {
      active = false;
      subscription.close();
    };
  }, [relay, tag, refresh]);

  useEffect(() => {
    likesClosed.current = false;
    subscribedLikeIds.current = new Set();
    likeSubs.current = [];
    return () => {
      likesClosed.current = true;
      for (const sub of likeSubs.current) sub.close();
      likeSubs.current = [];
      subscribedLikeIds.current = new Set();
    };
  }, [relay]);

  useEffect(() => {
    const newIds = items
      .filter((item) => item.kind === POST_KIND)
      .map((p) => p.id)
      .filter((id) => !subscribedLikeIds.current.has(id));
    if (newIds.length === 0) return;
    for (const id of newIds) subscribedLikeIds.current.add(id);

    function subscribeLikesBatch(ids: string[], until?: number) {
      if (likesClosed.current) return;
      const batch: Event[] = [];
      const filter: Filter =
        until === undefined
          ? { kinds: [REACTION_KIND], "#e": ids, limit: RELAY_PAGE_LIMIT }
          : { kinds: [REACTION_KIND], "#e": ids, until, limit: RELAY_PAGE_LIMIT };

      const sub = relay.subscribe([filter], {
        eoseTimeout: EOSE_TIMEOUT_MS,
        onevent(event) {
          if (event.kind !== REACTION_KIND) return;
          batch.push(event);
          setLikesById((current) =>
            current[event.id] ? current : { ...current, [event.id]: event },
          );
        },
        oneose() {
          if (likesClosed.current || batch.length < RELAY_PAGE_LIMIT) return;
          const oldest = batch.reduce((min, e) => Math.min(min, e.created_at), Infinity);
          if (until !== undefined) sub.close();
          if (!Number.isFinite(oldest)) return;
          const nextUntil = until !== undefined && oldest >= until ? oldest - 1 : oldest;
          subscribeLikesBatch(ids, nextUntil);
        },
      });
      likeSubs.current.push(sub);
    }

    subscribeLikesBatch(newIds);
  }, [relay, items]);

  function setHidden(key: string, hide: boolean) {
    setHiddenLikes((prev) => {
      const next = new Set(prev);
      if (hide) next.add(key);
      else next.delete(key);
      localStorage.setItem(HIDDEN_LIKES_KEY, JSON.stringify([...next]));
      return next;
    });
  }

  function toggleThread(id: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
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
  if (items.length === 0) return <p className="muted">No posts yet. Say hello!</p>;

  const allLikes = Object.values(likesById);
  // Only notes participate in threads. Keep calendar cards in their original feed positions.
  const groups = groupThreads(items.filter((item) => item.kind === 1));
  const threads = new Map(groups.map((rows) => [rows[0].event.id, rows]));

  return (
    <section className="feed" aria-label="Posts">
      {/* Keep posts as keyed siblings so a late parent can move a post without remounting its composer. */}
      {items.flatMap((event) => {
        const calendarEvent = parseCalendarEvent(event);
        if (calendarEvent) {
          const canEdit = Boolean(canCreateEvents && currentPubkey === event.pubkey);
          return (
            <EventCard
              key={`${event.pubkey}:${event.kind}:${calendarEvent.dTag}`}
              event={calendarEvent}
              profile={profiles[event.pubkey]}
              handle={handles.get(event.pubkey)}
              canEdit={canEdit}
              onEdit={onEditEvent}
            />
          );
        }
        const rows = threads.get(event.id);
        if (!rows) return [];
        const rootId = rows[0].event.id;
        const expanded = !collapsed.has(rootId);
        const count = rows.length - 1;
        return rows.map(({ event, depth, parent, missing }) => {
          const author =
            parent &&
            (profiles[parent.pubkey]?.name ||
              handles.get(parent.pubkey) ||
              shortKey(parent.pubkey));
          const raw = countLikes(allLikes, event.id, viewerPubkey);
          const hidden = Boolean(viewerPubkey && hiddenLikes.has(`${viewerPubkey}:${event.id}`));
          const likedByMe = raw.likedByMe && !hidden;
          const likeCount = hidden && raw.likedByMe ? Math.max(0, raw.count - 1) : raw.count;
          return (
            <div
              key={`${event.id}:${viewerPubkey ?? ""}`}
              hidden={depth > 0 && !expanded}
              className={depth ? "thread-reply" : undefined}
              style={{ marginInlineStart: Math.min(depth, 3) * 12 }}
            >
              <Post
                event={event}
                profile={profiles[event.pubkey]}
                handle={handles.get(event.pubkey)}
                likeCount={likeCount}
                likedByMe={likedByMe}
                canLike={Boolean(secretKey)}
                onLike={toggleLike}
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
                {secretKey && <Report post={event} relay={relay} secretKey={secretKey} />}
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
