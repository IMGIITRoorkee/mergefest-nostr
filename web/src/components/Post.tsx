import { useState } from "react";
import { nip19, type Event } from "nostr-tools";
import { formatTime, type Profile } from "../lib/posts";
import { shortKey } from "../lib/keys";
import { splitHashtags } from "../lib/hashtags";
import type { Handles } from "../lib/handles";
import { splitReferences } from "../lib/mentions";

type Props = {
  handles?: Handles;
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
            {formatTime(event.created_at)}
          </time>
        </header>
        {context && <div className="reply-context">{context}</div>}
        <p className="post-content">
          {splitReferences(event.content).flatMap(({ text, reference }, part) =>
            reference ? (
              <a
                key={`ref-${part}`}
                className={
                  reference.type === "event"
                    ? "event-reference"
                    : handles?.has(reference.key)
                      ? "mention"
                      : "mention unknown"
                }
                href={`nostr:${reference.text.replace(/^nostr:/i, "")}`}
                title={
                  reference.type === "profile" && !handles?.has(reference.key)
                    ? `Not a member: ${reference.key}`
                    : reference.key
                }
              >
                {reference.type === "event"
                  ? `${nip19.noteEncode(reference.key).slice(0, 11)}…${nip19.noteEncode(reference.key).slice(-4)}`
                  : handles?.has(reference.key)
                    ? `@${handles.get(reference.key)}`
                    : shortKey(reference.key)}
              </a>
            ) : (
              splitHashtags(text).map(({ text, tag }, index) =>
                tag ? (
                  <a
                    key={`${part}-${index}`}
                    className="hashtag"
                    href={"?tag=" + encodeURIComponent(tag)}
                  >
                    {text}
                  </a>
                ) : (
                  text
                ),
              )
            ),
          )}
        </p>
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
        </footer>
      </div>
    </article>
  );
}
