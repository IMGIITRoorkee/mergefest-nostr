import type { Event } from "nostr-tools";
import type { Handles } from "../lib/handles";
import { Post } from "./Post";
import { RelayStatus } from "./RelayStatus";

type Props = {
  posts: Event[];
  handles: Handles;
  onRetry: (event: Event, urls: string[]) => void;
};

/**
 * Your posts that reached other relays but not ours. The campus feed only shows what our
 * relay has, so they're shown here, with their status, until our relay takes them.
 */
export function PendingPosts({ posts, handles, onRetry }: Props) {
  if (posts.length === 0) return null;
  return (
    <section className="feed pending-posts" aria-label="Not on the campus relay yet">
      <h2 className="pending-title">Not on the campus relay yet</h2>
      {posts.map((event) => (
        <Post key={event.id} event={event} handle={handles.get(event.pubkey)}>
          <RelayStatus event={event} onRetry={onRetry} />
        </Post>
      ))}
    </section>
  );
}
