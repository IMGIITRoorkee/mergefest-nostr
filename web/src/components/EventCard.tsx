import { useEffect, useState, type ReactNode } from "react";
import {
  buildSingleEventIcs,
  calendarFeedUrl,
  eventStatus,
  formatEventSchedule,
  type CalendarEvent,
} from "../lib/events";
import { publicKeyOf, shortKey } from "../lib/keys";
import { authorHref, followLink } from "../lib/route";
import type { Profile } from "../lib/posts";
import { Registration } from "./Registration";
import { RelativeTime } from "./RelativeTime";
import { TextContent } from "./TextContent";
import { RoleBadge } from "./RoleBadge";

type Props = {
  event: CalendarEvent;
  secretKey?: Uint8Array | null;
  profile?: Profile;
  handle?: string;
  canEdit?: boolean;
  onEdit?: (event: CalendarEvent) => void;
  bookmarkedByMe?: boolean;
  canBookmark?: boolean;
  onBookmark?: (event: CalendarEvent) => Promise<void> | void;
  /** Extra controls under the card, like Report. */
  children?: ReactNode;
};

export function EventCard({
  event,
  secretKey,
  profile,
  handle,
  canEdit,
  onEdit,
  bookmarkedByMe = false,
  canBookmark = false,
  onBookmark,
  children,
}: Props) {
  const [copied, setCopied] = useState(false);
  const [bookmarking, setBookmarking] = useState(false);
  const [bookmarkError, setBookmarkError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  const capacity = event.kind === 31923 && event.rawTags.find((t) => t[0] === "capacity")?.[1];
  const status = eventStatus(event, now);
  const statusClass = status ? status.toLowerCase().replace(/\s+/g, "-") : "";
  const name = profile?.name || handle || shortKey(event.pubkey);
  const { dateLabel, timeLabel } = formatEventSchedule(event);
  const feedUrl = handle ? calendarFeedUrl(handle) : null;

  function downloadSingleEvent() {
    const ics = buildSingleEventIcs(event);
    const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${event.dTag || "event"}.ics`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  async function copyFeedUrl() {
    if (!feedUrl) return;
    try {
      await navigator.clipboard.writeText(feedUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      window.prompt("Copy this calendar feed URL to subscribe:", feedUrl);
    }
  }

  async function handleBookmark() {
    if (!canBookmark || bookmarking || !onBookmark) return;
    setBookmarking(true);
    setBookmarkError("");
    try {
      await onBookmark(event);
    } catch (err) {
      setBookmarkError(err instanceof Error ? err.message : String(err));
    } finally {
      setBookmarking(false);
    }
  }

  const profileHref = authorHref(event.pubkey, handle);
  const identity = (
    <>
      <strong className="post-name">{name}</strong>
      {handle ? (
        <span className="post-handle">
          @{handle}
          <span className="tick" title="Verified member of this relay" aria-label="verified">
            ✓
          </span>
        </span>
      ) : (
        <span className="post-handle">{shortKey(event.pubkey)}</span>
      )}
    </>
  );
  return (
    <article className="post" data-id={event.id}>
      <a
        className="avatar author-link"
        href={profileHref}
        tabIndex={-1}
        aria-hidden="true"
        onClick={followLink}
      >
        {name.charAt(0).toUpperCase()}
      </a>
      <div className="post-body">
        <header className="post-header">
          <a className="author-link" href={profileHref} onClick={followLink}>
            {identity}
          </a>
          <RoleBadge pubkey={event.pubkey} />
          <RelativeTime createdAt={event.createdAt} />
        </header>

        <div className={status === "Ended" ? "event-card event-card-ended" : "event-card"}>
          <div className="event-card-top">
            <div className="event-badge">
              {event.kind === 31922 ? "Whole-day event" : "Campus event"}
            </div>
            {status && <span className={`event-status event-status-${statusClass}`}>{status}</span>}
          </div>
          <h3 className="event-title">{event.title}</h3>
          <dl className="event-meta">
            <div>
              <dt>Date</dt>
              <dd>{dateLabel}</dd>
            </div>
            <div>
              <dt>Time</dt>
              <dd>{timeLabel}</dd>
            </div>
            {event.location && (
              <div>
                <dt>Place</dt>
                <dd>{event.location}</dd>
              </div>
            )}
          </dl>

          {event.description && <TextContent content={event.description} />}

          {capacity && secretKey && (
            <Registration
              key={publicKeyOf(secretKey)}
              secret={secretKey}
              workshop={`31923:${event.pubkey}:${event.dTag}`}
              capacity={capacity}
            />
          )}
          <div className="event-actions">
            <button type="button" className="event-btn" onClick={downloadSingleEvent}>
              Add to calendar
            </button>
            {canBookmark && (
              <button
                type="button"
                className={`bookmark-button${bookmarkedByMe ? " bookmarked" : ""}`}
                aria-label={bookmarkedByMe ? "Remove bookmark" : "Bookmark"}
                title={bookmarkedByMe ? "Remove bookmark" : "Bookmark"}
                aria-pressed={bookmarkedByMe}
                disabled={bookmarking}
                onClick={handleBookmark}
              >
                <span className="bookmark-icon" aria-hidden="true">
                  {bookmarkedByMe ? "★" : "☆"}
                </span>
                <span>{bookmarkedByMe ? "Saved" : "Bookmark"}</span>
              </button>
            )}
            {feedUrl && (
              <>
                <button
                  type="button"
                  className="event-btn secondary"
                  onClick={copyFeedUrl}
                  title={feedUrl}
                >
                  {copied ? "Feed link copied" : "Subscribe"}
                </button>
                <a className="event-feed-link" href={feedUrl}>
                  .ics feed
                </a>
              </>
            )}
            {canEdit && onEdit && (
              <button type="button" className="link" onClick={() => onEdit(event)}>
                Edit
              </button>
            )}
            {bookmarkError && <span className="error">{bookmarkError}</span>}
          </div>
        </div>
        {children}
      </div>
    </article>
  );
}
