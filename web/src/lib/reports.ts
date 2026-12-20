import { nip98, type Event, type EventTemplate } from "nostr-tools";
import type { Signer } from "./signer";

export const reasons = {
  spam: "Spam",
  impersonation: "Impersonation",
  profanity: "Abuse",
  other: "Other",
};

// Profiles and calendar events can be replaced by a new version, so a report on one also names
// its slot (NIP-01 "a" address: kind:pubkey:d). Then it still counts after the author edits it.
const SLOT_KINDS = [0, 31922, 31923];

export async function signReport(
  post: Event,
  reason: keyof typeof reasons,
  signer: Signer,
): Promise<Event> {
  const target = ["e", post.id];
  const author = ["p", post.pubkey];
  // NIP-56 categorizes impersonation as a report about the author.
  (reason === "impersonation" ? author : target).push(reason);
  const tags = [target, author];
  if (SLOT_KINDS.includes(post.kind)) {
    // A profile (kind 0) has no d: its slot is always "", whatever tags it carries.
    const d = post.kind === 0 ? "" : (post.tags.find((tag) => tag[0] === "d")?.[1] ?? "");
    tags.splice(1, 0, ["a", `${post.kind}:${post.pubkey}:${d}`]);
  }
  const template: EventTemplate = {
    kind: 1984,
    created_at: Math.floor(Date.now() / 1000),
    content: "",
    tags,
  };
  return signer.signEvent(template);
}

export type Summary = {
  post: Event;
  reporter_count: number;
  reasons: string[];
  hidden: boolean;
  /** For a profile or calendar event: its slot (kind:pubkey:d). Hiding by it survives edits. */
  address?: string;
};

export async function adminRequest(signer: Signer, path: string, method = "GET") {
  const url = new URL("/api/admin/" + path, window.location.origin).href;
  const authorization = await nip98.getToken(url, method, (event) => signer.signEvent(event), true);
  return fetch(url, { method, headers: { Authorization: authorization } });
}
