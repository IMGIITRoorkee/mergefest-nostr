import { finalizeEvent, nip98, type Event } from "nostr-tools";
import { nowSeconds } from "./clock";
import { NOTICE_KIND, CALENDAR_KINDS } from "./events";

export const reasons = {
  spam: "Spam",
  impersonation: "Impersonation",
  profanity: "Abuse",
  other: "Other",
};

// Profiles, notices and calendar events can be replaced by a new version, so a report on one also names
// its slot (NIP-01 "a" address: kind:pubkey:d). Then it still counts after the author edits it.
const SLOT_KINDS = [0, NOTICE_KIND, ...CALENDAR_KINDS];

export function signReport(post: Event, reason: keyof typeof reasons, key: Uint8Array) {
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
  return finalizeEvent(
    {
      kind: 1984,
      created_at: nowSeconds(),
      content: "",
      tags,
    },
    key,
  );
}

export type Summary = {
  post: Event;
  reporter_count: number;
  reasons: string[];
  hidden: boolean;
  dismissed?: boolean;
  /** For a profile, notice or calendar event: its slot (kind:pubkey:d). Hiding by it survives edits. */
  address?: string;
};

export function adminRequest(key: Uint8Array, path: string, method = "GET", reason?: string) {
  return signedRequest(key, "/api/admin/" + path, method, reason);
}

export type HiddenNotice = { id: string; created_at: number; reason: string | null };

export async function hiddenNotices(key: Uint8Array): Promise<HiddenNotice[]> {
  const response = await signedRequest(key, "/api/me/hidden-posts", "GET");
  if (!response.ok) throw new Error("Could not load moderation notices");
  const notices = await response.json();
  return Array.isArray(notices) ? notices : [];
}

async function signedRequest(key: Uint8Array, path: string, method: string, reason?: string) {
  const url = new URL(path, window.location.origin).href;
  const authorization = await nip98.getToken(
    url,
    method,
    (event) => finalizeEvent({ ...event, created_at: nowSeconds() }, key),
    true,
  );
  const headers = { Authorization: authorization };
  if (!reason) return fetch(url, { method, headers });
  return fetch(url, {
    method,
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ reason }),
  });
}
