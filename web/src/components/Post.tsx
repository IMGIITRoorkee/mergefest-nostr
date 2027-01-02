import { useContext, useEffect, useState } from "react";
import type { Event } from "nostr-tools";
import { NOTICE_KIND } from "../lib/events";
import { LongNotice, type NoticeEditor } from "./LongNotice";
import { publishedAt } from "../lib/notices";
import { formatFullTime, type Profile } from "../lib/posts";
import { shortKey } from "../lib/keys";
import { postLink } from "../lib/post-links";
import { PrintNotice } from "./PrintNotice";
import { RelativeTime } from "./RelativeTime";
import { TextContent } from "./TextContent";
import { RoleBadge, RolesContext } from "./RoleBadge";

import type { Handles } from "../lib/handles";

type Props = {
  handles?: Handles;
  event: Event;
  relayUrl?: string;
  children?: React.ReactNode;
  noticeEditor?: NoticeEditor;
  pollContent?: React.ReactNode;
  context?: string;
  /** Like "Expires in 2 days", for a post that goes away. */
  expiry?: string;
  profile?: Profile;
  /** The author's handle on this relay, if they are a member. */
  handle?: string;
  /** Handle of the member who signed on behalf of a club, if known. */
  postedByHandle?: string;
  likeCount?: number;
  likedByMe?: boolean;
  canLike?: boolean;
  onLike?: (post: Event) => Promise<void> | void;
  bookmarkedByMe?: boolean;
  canBookmark?: boolean;
  onBookmark?: (post: Event) => Promise<void> | void;
  canFollow?: boolean;
  isFollowing?: boolean;
  onToggleFollow?: (pubkey: string) => Promise<void> | void;
  /** Hides this person's posts. Leave it out on your own posts. */
  onMute?: (pubkey: string, name: string) => Promise<void>;
};

function validHttpsUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function Post({
  event,
  handles,
  relayUrl,
  profile,
  handle,
  postedByHandle,
  children,
  noticeEditor,
  pollContent,
  context,
  expiry,
  likeCount = 0,
  likedByMe = false,
  canLike = false,
  onLike,
  bookmarkedByMe = false,
  canBookmark = false,
  onBookmark,
  canFollow = false,
  isFollowing = false,
  onToggleFollow,
  onMute,
}: Props) {
  const [followingBusy, setFollowingBusy] = useState(false);
  const [followError, setFollowError] = useState("");
  const [muting, setMuting] = useState(false);
  const [muteError, setMuteError] = useState("");
  const [liking, setLiking] = useState(false);
  const [likeError, setLikeError] = useState("");
  const [printing, setPrinting] = useState(false);
  const [bookmarking, setBookmarking] = useState(false);
  const [bookmarkError, setBookmarkError] = useState("");
  const [copyStatus, setCopyStatus] = useState<"idle" | "copying" | "copied" | "manual">("idle");
  const link = event.kind === 1 && relayUrl ? postLink(event, relayUrl) : null;
  const authorRole = useContext(RolesContext).get(event.pubkey);
  const postedBy =
    authorRole === "club"
      ? event.tags.find(
          (t) => t[0] === "posted-by" && typeof t[1] === "string" && t[1] && t[1] !== event.pubkey,
        )?.[1]
      : undefined;

  useEffect(() => {
    if (copyStatus !== "copied") return;
    const timer = setTimeout(() => setCopyStatus("idle"), 2000);
    return () => clearTimeout(timer);
  }, [copyStatus]);

  async function copyLink() {
    if (!link || copyStatus === "copying") return;
    setCopyStatus("copying");
    try {
      await navigator.clipboard.writeText(link);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("manual");
    }
  }

  const name = profile?.name || handle || shortKey(event.pubkey);
  const notice = event.kind === NOTICE_KIND;
  const original = notice ? publishedAt(event) : event.created_at;
  const picture = validHttpsUrl(profile?.picture);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showPicture = picture !== undefined && picture !== failedUrl;

  async function handleLike() {
    if (!canLike || liking || !onLike) return;
    setLiking(true);
    setLikeError("");
    try {
      await onLike(event);
    } catch (err) {
      setLikeError(err instanceof Error ? err.message : String(err));
    } finally {
      setLiking(false);
    }
  }

  async function handleFollow() {
    if (!onToggleFollow || followingBusy) return;
    setFollowingBusy(true);
    setFollowError("");
    try {
      await onToggleFollow(event.pubkey);
    } catch (err) {
      setFollowError(err instanceof Error ? err.message : "Could not update follow");
    } finally {
      setFollowingBusy(false);
    }
  }

  async function handleMute() {
    if (!onMute || muting) return;
    setMuting(true);
    setMuteError("");
    try {
      await onMute(event.pubkey, name);
    } catch (err) {
      setMuteError(err instanceof Error ? err.message : String(err));
    } finally {
      setMuting(false);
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

  return (
    <article className="post" data-id={event.id}>
      <div className="avatar" aria-hidden="true">
        {showPicture ? (
          <img src={picture} alt="" onError={() => setFailedUrl(picture)} />
        ) : (
          name.charAt(0).toUpperCase()
        )}
      </div>
      <div className="post-body">
        <header className="post-header">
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
          <RoleBadge pubkey={event.pubkey} />
          {postedBy && (
            <span className="posted-by">
              posted by {postedByHandle ? `@${postedByHandle}` : shortKey(postedBy)}
            </span>
          )}
          {link ? (
            <a className="post-permalink" data-post-route href={link}>
              <RelativeTime createdAt={original} />
            </a>
          ) : (
            <RelativeTime createdAt={original} />
          )}
          {original < event.created_at && (
            <span className="muted" title={formatFullTime(event.created_at)}>
              Edited
            </span>
          )}
          {expiry && <span className="post-expiry">{expiry}</span>}
          {canFollow && (
            <button
              type="button"
              className={`follow-button${isFollowing ? " following" : ""}`}
              aria-label={isFollowing ? "Unfollow" : "Follow"}
              aria-pressed={isFollowing}
              disabled={followingBusy}
              onClick={handleFollow}
            >
              {isFollowing ? "Following" : "Follow"}
            </button>
          )}
        </header>
        {context && <div className="reply-context">{context}</div>}
        {notice ? (
          <LongNotice event={event} editor={noticeEditor} />
        ) : (
          <TextContent content={event.content} handles={handles} />
        )}
        {pollContent}
        <footer className="post-actions">
          {event.kind === 1 && (
            <button
              type="button"
              className={`like-button${likedByMe ? " liked" : ""}`}
              aria-label={likedByMe ? `Unlike (${likeCount})` : `Like (${likeCount})`}
              aria-pressed={likedByMe}
              disabled={!canLike || liking}
              onClick={handleLike}
            >
              <span className="like-icon" aria-hidden="true">
                {likedByMe ? "♥" : "♡"}
              </span>
              <span>{likeCount}</span>
            </button>
          )}
          {event.kind === 1 && (
            <button type="button" className="link" onClick={() => setPrinting(true)}>
              Print
            </button>
          )}
          {link && (
            <button type="button" className="link" aria-live="polite" onClick={copyLink}>
              {copyStatus === "copied" ? "Copied" : "Copy link"}
            </button>
          )}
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
            </button>
          )}
          {children}
          {onMute && (
            <button type="button" className="link report" disabled={muting} onClick={handleMute}>
              Mute {name}
            </button>
          )}
          {muteError && <span className="error">{muteError}</span>}
          {likeError && <span className="error">{likeError}</span>}
          {followError && <span className="error">{followError}</span>}
          {bookmarkError && <span className="error">{bookmarkError}</span>}
        </footer>
        {copyStatus === "manual" && link && (
          <label className="copy-link-fallback">
            Copy this link by hand
            <input readOnly value={link} onFocus={(event) => event.currentTarget.select()} />
          </label>
        )}
      </div>
      {printing && (
        <PrintNotice
          event={event}
          handle={handle}
          name={profile?.name}
          onClose={() => setPrinting(false)}
        />
      )}
    </article>
  );
}
