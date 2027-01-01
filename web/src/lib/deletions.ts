import { finalizeEvent, type Event } from "nostr-tools";
import { nowSeconds } from "./clock";
import { embeddedOriginal, REPOST_KIND, repostedId } from "./reposts";

export const DELETION_KIND = 5;

/** Ask for this post to be deleted. Only works for the post's own author. */
export function signDeletion(post: Event, key: Uint8Array): Event {
  return finalizeEvent(
    {
      kind: DELETION_KIND,
      created_at: nowSeconds(),
      // "k" says what kind of event is being deleted, as NIP-09 suggests.
      tags: [
        ["e", post.id],
        ["k", String(post.kind)],
      ],
      content: "",
    },
    key,
  );
}

/**
 * Take out the items a deletion request names. Like the relay, only trust it for the
 * requester's own events: anyone can name someone else's post in an "e" tag.
 */
export function removeDeleted(items: Event[], deletion: Event): Event[] {
  if (deletion.kind !== DELETION_KIND) return items;
  const targets = new Set(
    deletion.tags.filter((tag) => tag[0] === "e" && tag[1]).map((tag) => tag[1]),
  );
  const author = deletion.pubkey;
  const kept = items.filter((item) => {
    if (targets.has(item.id) && item.pubkey === author) return false;
    // A repost carries a copy of the post, so it goes when the post does.
    if (item.kind !== REPOST_KIND || !targets.has(repostedId(item) ?? "")) return true;
    const named = item.tags.some(([name, key]) => name === "p" && key === author);
    return !named && embeddedOriginal(item)?.pubkey !== author;
  });
  return kept.length === items.length ? items : kept;
}
