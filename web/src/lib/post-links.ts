import { nip19, type Event } from "nostr-tools";

const hexKey = /^[0-9a-f]{64}$/;

/** A shareable URL on the current app, including its deployment path. */
export function postLink(post: Pick<Event, "id" | "pubkey">, relayUrl: string): string | null {
  if (!hexKey.test(post.id) || !hexKey.test(post.pubkey)) return null;
  const code = nip19.neventEncode({
    id: post.id,
    author: post.pubkey,
    relays: [relayUrl],
    kind: 1,
  });
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("post", code);
  return url.href;
}

/** Only the note ID is used to query Chaupal. The other fields are untrusted hints. */
export function postIdFromLink(code: string): string | null {
  try {
    const decoded = nip19.decode(code);
    if (decoded.type !== "nevent") return null;
    const { id, author, kind } = decoded.data;
    if (!hexKey.test(id) || (author !== undefined && !hexKey.test(author))) return null;
    if (kind !== undefined && kind !== 1) return null;
    return id;
  } catch {
    return null;
  }
}
