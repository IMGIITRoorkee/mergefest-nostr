import { useEffect, useMemo, useState } from "react";
import { finalizeEvent, verifyEvent, type Event, type Relay } from "nostr-tools";
import { nowSeconds } from "./clock";

export const REPOST_KIND = 6;
const HEX = /^[0-9a-f]{64}$/;

/** The id of the post being reposted, from the "e" tag. */
export function repostedId(repost: Event): string | null {
  const tag = repost.tags.find(([name, id]) => name === "e" && HEX.test(id ?? ""));
  return tag?.[1] ?? null;
}

/** The post carried inside a repost, only if it is genuine. Anyone can write anything there. */
export function embeddedOriginal(repost: Event): Event | null {
  try {
    const event = JSON.parse(repost.content) as Event;
    if (event.kind !== 1 || event.id !== repostedId(repost)) return null;
    return verifyEvent(event) ? event : null;
  } catch {
    return null;
  }
}

export function buildRepost(
  post: Event,
  relayUrl: string,
  secretKey: Uint8Array,
  createdAt = nowSeconds(),
): Event {
  // Reposting a repost reposts the original.
  const original = post.kind === REPOST_KIND ? embeddedOriginal(post) : post;
  if (!original || original.kind !== 1) throw new Error("This post can't be reposted");
  const { id, pubkey, created_at, kind, tags, content, sig } = original;
  return finalizeEvent(
    {
      kind: REPOST_KIND,
      created_at: createdAt,
      tags: [
        ["e", id, relayUrl],
        ["p", pubkey],
      ],
      content: JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig }),
    },
    secretKey,
  );
}

/** Turn reposts into their originals, show each post once, and note who reposted it. */
export function mergeReposts(items: Event[], fetched: ReadonlyMap<string, Event> = new Map()) {
  const originals = new Map<string, Event>();
  for (const item of items) if (item.kind !== REPOST_KIND) originals.set(item.id, item);

  // Only a member's first repost of a post moves it up, so reposting it again
  // and again can't keep it at the top. Items are newest first.
  const first = new Map<string, Event>();
  for (const item of items) {
    if (item.kind === REPOST_KIND) first.set(`${item.pubkey}:${repostedId(item)}`, item);
  }

  const repostedBy = new Map<string, string[]>();
  const seen = new Set<string>();
  const posts: Event[] = [];
  // A post sits where its newest first-time repost is.
  for (const item of items) {
    let post = item;
    if (item.kind === REPOST_KIND) {
      const id = repostedId(item);
      if (!id || first.get(`${item.pubkey}:${id}`) !== item) continue;
      const original = originals.get(id) ?? fetched.get(id) ?? embeddedOriginal(item);
      if (!original) continue;
      post = original;
      const keys = repostedBy.get(id) ?? [];
      if (!keys.includes(item.pubkey)) repostedBy.set(id, [...keys, item.pubkey]);
    }
    if (seen.has(post.id)) continue;
    seen.add(post.id);
    posts.push(post);
  }
  return { posts, repostedBy };
}

/** Ask the relay for originals that a repost didn't carry properly. */
export function useOriginals(relay: Relay, items: Event[]) {
  const [fetched, setFetched] = useState(() => new Map<string, Event>());
  const missing = useMemo(() => {
    const have = new Set(items.map((item) => item.id));
    const ids = items.flatMap((item) => {
      if (item.kind !== REPOST_KIND) return [];
      const id = repostedId(item);
      return id && !have.has(id) && !embeddedOriginal(item) ? [id] : [];
    });
    return [...new Set(ids)].sort().join(",");
  }, [items]);

  useEffect(() => {
    if (!missing) return;
    const sub = relay.subscribe([{ ids: missing.split(","), kinds: [1] }], {
      onevent(event) {
        setFetched((current) => new Map(current).set(event.id, event));
      },
      oneose() {
        sub.close();
      },
    });
    return () => sub.close();
  }, [relay, missing]);

  return fetched;
}
