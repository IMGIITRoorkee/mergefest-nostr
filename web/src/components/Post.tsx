import { useEffect, useState } from "react";
import type { Event } from "nostr-tools";
import { formatTime, type Profile } from "../lib/posts";
import { shortKey } from "../lib/keys";
import { postLink } from "../lib/post-links";
import { TextContent } from "./TextContent";

type Props = {
  event: Event;
  relayUrl?: string;
  showLikes?: boolean;
  children?: React.ReactNode;
  context?: string;
  profile?: Profile;
  /** The author's handle on this relay, if they are a member. */
  handle?: string;
  likeCount?: number;
  likedByMe?: boolean;
  canLike?: boolean;
  onLike?: (post: Event) => Promise<void> | void;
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
  relayUrl,
  showLikes = true,
  profile,
  handle,
  children,
  context,
  likeCount = 0,
  likedByMe = false,
  canLike = false,
  onLike,
}: Props) {
  const [liking, setLiking] = useState(false);
  const [likeError, setLikeError] = useState("");
  const [copyStatus, setCopyStatus] = useState<"idle" | "copying" | "copied" | "manual">("idle");
  const link = relayUrl ? postLink(event, relayUrl) : null;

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
            {link ? (
              <a className="post-permalink" data-post-route href={link}>
                {formatTime(event.created_at)}
              </a>
            ) : (
              formatTime(event.created_at)
            )}
          </time>
        </header>
        {context && <div className="reply-context">{context}</div>}
        <TextContent content={event.content} />
        <footer className="post-actions">
          {showLikes && (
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
          {link && (
            <button type="button" className="link" aria-live="polite" onClick={copyLink}>
              {copyStatus === "copied" ? "Copied" : "Copy link"}
            </button>
          )}
          {children}
          {likeError && <span className="error">{likeError}</span>}
        </footer>
        {copyStatus === "manual" && link && (
          <label className="copy-link-fallback">
            Copy this link by hand
            <input readOnly value={link} onFocus={(event) => event.currentTarget.select()} />
          </label>
        )}
      </div>
    </article>
  );
}
