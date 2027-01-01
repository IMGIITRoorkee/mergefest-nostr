import type { Event, Filter } from "nostr-tools";
import { signatureIsValid } from "./checkNotice";
import { NOTICE_KIND } from "./events";
import type { Printed } from "./noticeCode";
import { noticeTag } from "./notices";

/** Only the parts of a relay this needs, so tests can pass a fake. */
export type Subscriber = {
  subscribe: (
    filters: Filter[],
    handlers: { onevent: (event: Event) => void; oneose: () => void },
  ) => { close: () => void };
};

const DELETION_KIND = 5;
export const LOOKUP_TIMEOUT_MS = 8000;

/** Every event matching the filters that the relay has, once it says it has sent them all. */
function query(relay: Subscriber, filters: Filter[], timeoutMs: number): Promise<Event[] | null> {
  return new Promise((resolve) => {
    const found: Event[] = [];
    let done = false;
    let sub: { close: () => void } | null = null;
    const finish = (result: Event[] | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sub?.close();
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      sub = relay.subscribe(filters, {
        onevent: (event) => found.push(event),
        oneose: () => finish(found),
      });
      if (done) sub.close();
    } catch {
      finish(null);
    }
  });
}

/** The post with this id, signature checked, or null if the relay doesn't have it. */
export async function fetchNotice(
  relay: Subscriber,
  id: string,
  timeoutMs = LOOKUP_TIMEOUT_MS,
): Promise<Event | null | undefined> {
  const events = await query(relay, [{ ids: [id] }], timeoutMs);
  if (events === null) return undefined; // no answer
  return events.find((event) => event.id === id && signatureIsValid(event)) ?? null;
}

/** Picks the versions of one long notice: same author and "d" tag. */
function versionFilter(pubkey: string, identifier: string): Filter {
  return { kinds: [NOTICE_KIND], authors: [pubkey], "#d": [identifier] };
}

function newestVersion(events: Event[], pubkey: string, identifier: string): Event | undefined {
  return events
    .filter(
      (event) =>
        event.kind === NOTICE_KIND &&
        event.pubkey === pubkey &&
        noticeTag(event, "d") === identifier &&
        signatureIsValid(event),
    )
    .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))[0];
}

/** The newest version of a printed long notice: null if it's gone, undefined if no answer. */
export async function fetchLongNotice(
  relay: Subscriber,
  { id, pubkey, identifier }: Printed,
  timeoutMs = LOOKUP_TIMEOUT_MS,
): Promise<Event | null | undefined> {
  const events = await query(relay, [{ ids: [id] }, versionFilter(pubkey, identifier)], timeoutMs);
  if (events === null) return undefined;
  return newestVersion(events, pubkey, identifier) ?? null;
}

export type NoticeStatus =
  | { state: "present" }
  | { state: "deleted"; at: number }
  | { state: "edited"; at: number } // a long notice with a newer version
  | { state: "missing" }
  | { state: "unknown" }; // offline, or the relay didn't answer

/**
 * Whether the notice is still on the relay. A NIP-09 deletion only counts when it's signed
 * by the notice's own author. Hidden posts aren't sent at all, so they show as missing.
 */
export async function noticeStatus(
  relay: Subscriber,
  notice: Event,
  timeoutMs = LOOKUP_TIMEOUT_MS,
): Promise<NoticeStatus> {
  const long = notice.kind === NOTICE_KIND;
  const identifier = long ? noticeTag(notice, "d") : "";
  const address = `${NOTICE_KIND}:${notice.pubkey}:${identifier}`;
  const deletions: Filter = { kinds: [DELETION_KIND], authors: [notice.pubkey] };
  const filters: Filter[] = [{ ids: [notice.id] }, { ...deletions, "#e": [notice.id] }];
  if (long) {
    filters.push({ ...deletions, "#a": [address] }, versionFilter(notice.pubkey, identifier));
  }
  const events = await query(relay, filters, timeoutMs);
  if (events === null) return { state: "unknown" };

  const deletion = events
    .filter(
      (event) =>
        event.kind === DELETION_KIND &&
        event.pubkey === notice.pubkey &&
        event.tags.some(
          (tag) =>
            (tag[0] === "e" && tag[1] === notice.id) ||
            // Deleting by address covers the versions that existed at the time.
            (long && tag[0] === "a" && tag[1] === address && event.created_at >= notice.created_at),
        ) &&
        signatureIsValid(event),
    )
    .sort((a, b) => a.created_at - b.created_at)[0];
  if (deletion) return { state: "deleted", at: deletion.created_at };
  const newest = long ? newestVersion(events, notice.pubkey, identifier) : undefined;
  if (newest && newest.id !== notice.id && newest.created_at >= notice.created_at) {
    return { state: "edited", at: newest.created_at };
  }
  if (events.some((event) => event.id === notice.id)) return { state: "present" };
  return { state: "missing" };
}
