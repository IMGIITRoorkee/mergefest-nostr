import { useEffect, useState, type MouseEvent } from "react";
import type { Event, Filter, Relay } from "nostr-tools";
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
import { Post } from "./Post";

type Props = {
  relay: Relay;
  handles: Handles;
  currentPubkey?: string | null;
  canCreateEvents?: boolean;
  onEditEvent?: (event: CalendarEvent) => void;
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

/** Matching posts and campus events, newest first, with new ones appearing as they arrive. */
function PostList({
  relay,
  handles,
  currentPubkey,
  canCreateEvents,
  onEditEvent,
  tag,
}: Props & { tag: string }) {
  const [items, setItems] = useState<Event[]>([]);
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // Kind 1 is a post, kinds 31922/31923 are NIP-52 calendar events, and kind 0 is a profile.
    const filter: Filter = { kinds: [1, ...CALENDAR_KINDS], limit: 200 };
    if (tag) filter["#t"] = [tag];
    const subscription = relay.subscribe([filter, { kinds: [0] }], {
      onevent(event) {
        if (event.kind === 0) {
          const profile = parseProfile(event);
          if (!profile) return;
          setProfiles((current) => {
            const old = current[event.pubkey];
            if (old && old.createdAt >= profile.createdAt) return current;
            return { ...current, [event.pubkey]: profile };
          });
        } else {
          // Skip calendar events whose `start` tag is missing or broken so they never break the feed.
          if (isCalendarKind(event.kind) && !parseCalendarEvent(event)) return;
          setItems((current) => upsertFeedItem(current, event));
        }
      },
      oneose() {
        setLoading(false);
      },
    });
    return () => subscription.close();
  }, [relay, tag]);

  if (loading) return <p className="muted">Loading posts…</p>;
  if (items.length === 0) return <p className="muted">No posts yet. Say hello!</p>;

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
          />
        );
      })}
    </section>
  );
}
