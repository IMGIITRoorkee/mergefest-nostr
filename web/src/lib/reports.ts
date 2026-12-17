import { finalizeEvent, nip98, type Event } from "nostr-tools";

export const reasons = {
  spam: "Spam",
  impersonation: "Impersonation",
  profanity: "Abuse",
  other: "Other",
};

export function signReport(post: Event, reason: keyof typeof reasons, key: Uint8Array) {
  const target = ["e", post.id];
  const author = ["p", post.pubkey];
  // NIP-56 categorizes impersonation as a report about the author.
  (reason === "impersonation" ? author : target).push(reason);
  return finalizeEvent(
    {
      kind: 1984,
      created_at: Math.floor(Date.now() / 1000),
      content: "",
      tags: [target, author],
    },
    key,
  );
}

export type Summary = {
  post: Event;
  reporter_count: number;
  reasons: string[];
  hidden: boolean;
};

export async function adminRequest(key: Uint8Array, path: string, method = "GET") {
  const url = new URL("/api/admin/" + path, window.location.origin).href;
  const authorization = await nip98.getToken(
    url,
    method,
    (event) => finalizeEvent(event, key),
    true,
  );
  return fetch(url, { method, headers: { Authorization: authorization } });
}
