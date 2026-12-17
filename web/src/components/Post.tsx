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
  onDelete?: () => void | Promise<void>;
  showTransparency?: boolean;
};

export function Post({
  event,
  profile,
  handle,
  children,
  context,
  onDelete,
  showTransparency = true,
}: Props) {
  const name = profile?.name || handle || shortKey(event.pubkey);

  return (
    <article className="post">
      <div className="avatar" aria-hidden="true">
        {name.charAt(0).toUpperCase()}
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
          <button type="button" className="link" onClick={() => void onDelete()}>
            Delete
          </button>
        )}
        {children}
      </div>
    </article>
  );
}
