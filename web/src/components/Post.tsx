import { useState } from "react";
import type { Event } from "nostr-tools";
import { formatTime, type Profile } from "../lib/posts";
import { shortKey } from "../lib/keys";
import { splitHashtags } from "../lib/hashtags";
import { TransparencyStatus } from "./TransparencyStatus";

type Props = {
  event: Event;
  children?: React.ReactNode;
  context?: string;
  profile?: Profile;
  /** The author's handle on this relay, if they are a member. */
  handle?: string;
  likeCount?: number;
  likedByMe?: boolean;
  canLike?: boolean;
  onLike?: (post: Event) => Promise<void> | void;
  onDelete?: () => void | Promise<void>;
  showTransparency?: boolean;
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
  profile,
  handle,
  children,
  context,
  likeCount = 0,
  likedByMe = false,
  canLike = false,
  onLike,
  onDelete,
  showTransparency = true,
}: Props) {
  const [liking, setLiking] = useState(false);
  const [likeError, setLikeError] = useState("");
  const [deleteError, setDeleteError] = useState("");

  const name = profile?.name || handle || shortKey(event.pubkey);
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

  async function handleDelete() {
    if (!onDelete) return;
    setDeleteError("");
    try {
      await onDelete();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <article className="post">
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
          <time className="post-time" dateTime={new Date(event.created_at * 1000).toISOString()}>
            {formatTime(event.created_at)}
          </time>
        </header>
        {context && <div className="reply-context">{context}</div>}
        <p className="post-content">
          {splitHashtags(event.content).map(({ text, tag }, index) =>
            tag ? (
              <a key={index} className="hashtag" href={"?tag=" + encodeURIComponent(tag)}>
                {text}
              </a>
            ) : (
              text
            ),
          )}
        </p>
        {showTransparency && (
          <TransparencyStatus eventId={event.id} createdAt={event.created_at} event={event} />
        )}
        {onDelete && (
          <button type="button" className="link" onClick={() => void handleDelete()}>
            Delete
          </button>
        )}
        <footer className="post-actions">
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
          {children}
          {likeError && <span className="error">{likeError}</span>}
          {deleteError && <span className="error">{deleteError}</span>}
        </footer>
      </div>
    </article>
  );
}
