import { useEffect, useReducer, useRef, useState, type MouseEvent } from "react";
import type { Event, Filter, Relay } from "nostr-tools";
import { fetchRelayInformation } from "nostr-tools/nip11";
import {
  CALENDAR_KINDS,
  isCalendarKind,
  parseCalendarEvent,
  upsertFeedItem,
  type CalendarEvent,
} from "../lib/events";
import type { Handles } from "../lib/handles";
import { parseProfile, type Profile } from "../lib/posts";
import { EventCard } from "./EventCard";
import { Report } from "./Report";
import { Post } from "./Post";

type Props = {
  relay: Relay;
  handles: Handles;
  currentPubkey?: string | null;
  canCreateEvents?: boolean;
  onEditEvent?: (event: CalendarEvent) => void;
  secretKey?: Uint8Array | null;
};

const PAGE_SIZE = 200;
const FEED_KINDS = [1, ...CALENDAR_KINDS];

// Ask again for this much of what we already have. It covers posts made in the same second as
// the last one we saw, and phones whose clocks are a little slow. Getting a post twice is
// fine, because upsertFeedItem skips the ones it has.
const OVERLAP_SECONDS = 60;

// nostr-tools calls oneose by itself if the relay takes too long to send EOSE. Its usual 4.4 s
// is too soon on bad Wi-Fi: we'd think we had everything when we didn't. This is longer than
// the ping in useRelay takes to notice a dead connection.
const EOSE_TIMEOUT_MS = 60_000;

function addFeedItem(items: Event[], event: Event) {
  if (isCalendarKind(event.kind) && !parseCalendarEvent(event)) return items;
  return upsertFeedItem(items, event);
}

function subscribeToPosts(
  relay: Relay,
  filters: Filter[],
  handlers: {
    onevent: (event: Event) => void;
    oneose: () => void;
    ontimeout: () => void;
    onclose?: () => void;
    onvisibility?: (version: string) => void;
  },
) {
  let active = true;
  // Expire the request before nostr-tools synthesizes EOSE for a partial page.
  const timeout = setTimeout(() => {
    active = false;
    if (relay.connected) handlers.ontimeout();
  }, EOSE_TIMEOUT_MS);
  const subscription = relay.subscribe(filters, {
    label: handlers.onvisibility ? "chaupal-feed" : undefined,
    eoseTimeout: EOSE_TIMEOUT_MS + 1000,
    onevent(event) {
      if (active) handlers.onevent(event);
    },
    oneose() {
      if (!active || !relay.connected) return;
      clearTimeout(timeout);
      handlers.oneose();
    },
    onclose() {
      clearTimeout(timeout);
      if (active && relay.connected) handlers.onclose?.();
      active = false;
    },
  });
  if (handlers.onvisibility) {
    subscription.oncustom = ([kind, , version]) => {
      if (active && kind === "VISIBILITY" && version) handlers.onvisibility?.(version);
    };
  }
  return () => {
    active = false;
    clearTimeout(timeout);
    subscription.close();
  };
}

function currentTag() {
  return new URLSearchParams(window.location.search).get("tag")?.trim().toLowerCase() ?? "";
}

export function Feed(props: Props) {
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);
  const [tag, setTag] = useState(currentTag);
  const [pageSize, setPageSize] = useState<number | null>(PAGE_SIZE);

  useEffect(() => {
    let active = true;
    fetchRelayInformation(props.relay.url)
      .then(({ limitation }) => {
        if (!active) return;
        const limit = limitation?.max_limit;
        setPageSize(
          limit && Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, PAGE_SIZE) : null,
        );
      })
      .catch(() => {
        if (active) setPageSize(null);
      });
    return () => {
      active = false;
    };
  }, [props.relay]);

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
      <PostList
        key={revision + ":" + tag}
        {...props}
        tag={tag}
        pageSize={pageSize}
        refresh={refresh}
      />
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
  tag,
  pageSize,
  refresh,
}: Props & { tag: string; pageSize: number | null; refresh: () => void }) {
  const [items, setItems] = useState<Event[]>([]);
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [cursor, setCursor] = useState<{ oldest: number; count: number } | null>(null);
  // Without a published limit, only an empty page proves we've reached the end.
  const until = cursor && cursor.count >= (pageSize ?? 1) ? cursor.oldest : null;
  const [paging, setPaging] = useState<"idle" | "loading" | "error">("idle");
  const loadButton = useRef<HTMLButtonElement>(null);

  // We have everything up to this time (in seconds), or 0 if the first load hasn't finished.
  // After a reconnect, only what came later is fetched. Feed gives each tag its own PostList,
  // so changing tag starts again from 0.
  const syncedTo = useRef(0);
  const visibility = useRef<string | null>(null);

  // useRelay gives us a new relay after each reconnect, so this runs again and catches up.
  useEffect(() => {
    let caughtUp = false;
    let newest = syncedTo.current;
    let oldest = Infinity;
    let count = 0;

    // Kind 1 is a post, kinds 31922/31923 are NIP-52 calendar events, and kind 0 is a profile.
    // Profiles are asked for separately so lots of posts can't push them out of the limit.
    const filter: Filter = { kinds: FEED_KINDS, limit: PAGE_SIZE };
    const profileFilter: Filter = { kinds: [0] };
    if (tag) filter["#t"] = [tag];
    if (syncedTo.current > 0) {
      // Catching up has no limit of 200, so we get as many missed posts as the relay allows.
      const since = Math.max(0, syncedTo.current - OVERLAP_SECONDS);
      filter.since = since;
      profileFilter.since = since;
      delete filter.limit;
    }

    return subscribeToPosts(relay, [filter, profileFilter], {
      ontimeout() {
        setAttempt((n) => n + 1);
      },
      // An unchanged version keeps the normal incremental catch-up on reconnect.
      onvisibility(version) {
        if (visibility.current !== null && visibility.current !== version) refresh();
        visibility.current = version;
      },
      onevent(event) {
        // The relay accepts posts dated up to 15 minutes ahead. Using such a date as it is
        // would skip everything posted between now and then, so never go past the present.
        const now = Math.floor(Date.now() / 1000);
        newest = Math.max(newest, Math.min(event.created_at, now));
        if (caughtUp) syncedTo.current = newest;

        if (event.kind === 0) {
          const profile = parseProfile(event);
          if (!profile) return;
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
          setItems((current) => addFeedItem(current, event));
        }
      },
      oneose() {
        // EOSE means all the saved posts have been sent. They come newest first, so if we
        // moved syncedTo before this and the connection dropped, we'd never ask for the
        // older ones.
        caughtUp = true;
        if (filter.since === undefined) setCursor({ oldest, count });
        syncedTo.current = newest;
        setLoading(false);
      },
    });
  }, [relay, tag, attempt, refresh]);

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
    const filter: Filter = { kinds: FEED_KINDS, until };
    if (tag) filter["#t"] = [tag];
    const filters: Filter[] = [{ ...filter, since: until }];
    if (until > 0) filters.push({ ...filter, until: until - 1, limit: pageSize ?? PAGE_SIZE });

    const page: Event[] = [];
    const retry = () => setPaging("error");
    return subscribeToPosts(relay, filters, {
      ontimeout: retry,
      onclose: retry,
      onevent(event) {
        page.push(event);
      },
      oneose() {
        const older = page.filter((event) => event.created_at < until);
        setItems((current) => page.reduce(addFeedItem, current));
        setCursor({ oldest: Math.min(...older.map((p) => p.created_at)), count: older.length });
        setPaging("idle");
      },
    });
  }, [relay, tag, until, paging, pageSize]);

  if (loading) return <p className="muted">Loading posts…</p>;
  if (items.length === 0 && until === null)
    return <p className="muted">No posts yet. Say hello!</p>;

  return (
    <section className="feed" aria-label="Posts">
      {items.map((event) => {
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
        return (
          <Post
            key={event.id}
            event={event}
            profile={profiles[event.pubkey]}
            handle={handles.get(event.pubkey)}
          >
            {secretKey && <Report post={event} relay={relay} secretKey={secretKey} />}
          </Post>
        );
      })}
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
