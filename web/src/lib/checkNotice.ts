import { verifyEvent, type Event } from "nostr-tools";
import { NOTICE_KIND } from "./events";
import { expiresAt, isExpired } from "./expiry";
import type { MemberRole } from "./handles";
import type { SavedList } from "./savedMembers";

/**
 * "Real" needs a member list fetched in the last 7 days. An older list could still name a
 * key that has since been removed or banned, so after that we can only say "can't tell".
 */
export const MAX_LIST_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A list from slightly in the future is a phone clock a little off; more than this isn't. */
const CLOCK_SLACK_MS = 10 * 60 * 1000;

const POST_KIND = 1;

export type Verdict = "real" | "not-valid" | "cant-tell";

export type CantTellReason =
  | "no-list" //       this phone has never saved who's who
  | "old-list" //      it has, but more than 7 days ago
  | "unknown-key" //   the list is fresh and doesn't have this key
  | "not-a-post" //    signed, but not a post
  | "needs-internet"; // the code only has the notice's id

export type NoticeCheck =
  | {
      verdict: "real";
      event: Event;
      handle: string;
      role?: MemberRole;
      listFetchedAt: number;
      /** When it expired (NIP-40), if it has. */
      expiredAt?: number;
    }
  | { verdict: "not-valid" }
  | {
      verdict: "cant-tell";
      reason: CantTellReason;
      event?: Event;
      /** The handle the saved list had for this key, however old it is. */
      handle?: string;
      role?: MemberRole;
      listFetchedAt?: number;
    };

/** A list fetched in the last 7 days, and not from (much) later than the phone's clock. */
export function isFresh(fetchedAt: number, now = Date.now()): boolean {
  const age = now - fetchedAt;
  return age <= MAX_LIST_AGE_MS && age >= -CLOCK_SLACK_MS;
}

/**
 * Checks the id and signature from scratch. nostr-tools remembers a passed check on the
 * event object itself, and that mark survives a copy with `...`, so we check a fresh object
 * holding only the event's fields.
 */
export function signatureIsValid(event: Event): boolean {
  const { id, pubkey, created_at, kind, tags, content, sig } = event;
  return verifyEvent({ id, pubkey, created_at, kind, tags, content, sig });
}

/** What a notice's code says, given the member list this phone last saved. */
export function checkNotice(
  event: Event | null,
  handles: SavedList<string> | null,
  roles: SavedList<MemberRole> | null,
  now = Date.now(),
): NoticeCheck {
  // verifyEvent recomputes the id from the content, so any change to the text, time, author
  // or tags fails here, as does a signature copied from another event.
  if (!event || !signatureIsValid(event)) return { verdict: "not-valid" };

  const handle = handles?.byKey[event.pubkey];
  // The role comes from its own list, which can be older than the handles list. An old
  // one could name the wrong role, so leave the role out rather than guess.
  const role = roles && isFresh(roles.fetchedAt, now) ? roles.byKey[event.pubkey] : undefined;
  const listFetchedAt = handles?.fetchedAt;
  const known = { event, handle, role, listFetchedAt };

  if (event.kind !== POST_KIND && event.kind !== NOTICE_KIND)
    return { verdict: "cant-tell", reason: "not-a-post", ...known };
  if (!handles) return { verdict: "cant-tell", reason: "no-list", event };

  if (!isFresh(handles.fetchedAt, now)) {
    return { verdict: "cant-tell", reason: "old-list", ...known };
  }
  if (!handle) return { verdict: "cant-tell", reason: "unknown-key", ...known };
  const expiredAt = isExpired(event, now / 1000) ? expiresAt(event)! : undefined;
  return { verdict: "real", event, handle, role, listFetchedAt: handles.fetchedAt, expiredAt };
}
