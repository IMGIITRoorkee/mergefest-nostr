import { nip98, type Event, type EventTemplate } from "nostr-tools";
import type { Signer } from "./signer";

export const reasons = {
  spam: "Spam",
  impersonation: "Impersonation",
  profanity: "Abuse",
  other: "Other",
};

export async function signReport(
  post: Event,
  reason: keyof typeof reasons,
  signer: Signer,
): Promise<Event> {
  const target = ["e", post.id];
  const author = ["p", post.pubkey];
  // NIP-56 categorizes impersonation as a report about the author.
  (reason === "impersonation" ? author : target).push(reason);
  const template: EventTemplate = {
    kind: 1984,
    created_at: Math.floor(Date.now() / 1000),
    content: "",
    tags: [target, author],
  };
  return signer.signEvent(template);
}

export type Summary = {
  post: Event;
  reporter_count: number;
  reasons: string[];
  hidden: boolean;
};

export async function adminRequest(signer: Signer, path: string, method = "GET") {
  const url = new URL("/api/admin/" + path, window.location.origin).href;
  const authorization = await nip98.getToken(url, method, (event) => signer.signEvent(event), true);
  return fetch(url, { method, headers: { Authorization: authorization } });
}
