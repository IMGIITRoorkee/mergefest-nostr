import type { Event, Filter, Relay } from "nostr-tools";
import { FEED_KINDS } from "./events";
import type { Handles } from "./handles";
import { noticeStatus } from "./noticeLookup";
import { shownTexts } from "./shownText";

export type Deleted = { event: Event; at: number };

export type VerificationResult = {
  status: "exact" | "near" | "deleted" | "none" | "empty";
  exact: Event[];
  near: Event[];
  /** Matches their authors have since deleted. These never count as confirmation. */
  deleted: Deleted[];
};

// Kept the same as _STOPWORDS in server/chaupal/filters.py.
const STOPWORDS = new Set(
  "a an and are as at be by for from in is it of on or that the this to was with".split(" "),
);
const FORWARD_PREFIX = /^(?:fwd|fw|forwarded)\s*:\s*/i;
const SEARCH_TIMEOUT_MS = 8_000;
// The relay refuses longer searches, and only uses the first 64 words of one anyway.
const MAX_SEARCH_CHARS = 1000;

/** Strip leading "Fwd:" / "FW:" prefixes and collapse extra whitespace. */
export function normalizeForwardedText(text: string): string {
  let cleaned = text.trim();
  while (FORWARD_PREFIX.test(cleaned)) {
    cleaned = cleaned.replace(FORWARD_PREFIX, "").trim();
  }
  return cleaned.replace(/\s+/g, " ");
}

/** Whether the text has any word the relay can search for. */
export function hasSearchableWords(text: string): boolean {
  const words = normalizeForwardedText(text).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return words.some((word) => !STOPWORDS.has(word.toLowerCase()));
}

/**
 * The words to search for. A mention is stored as a key, not as the "@handle" that was
 * pasted, so handles are left out, and a very long message is cut at a word.
 */
export function searchText(query: string): string {
  const text = normalizeForwardedText(query);
  const words = text.replace(/(^|\s)@[\w.-]+/g, "$1").trim() || text;
  if (words.length <= MAX_SEARCH_CHARS) return words;
  const cut = words.slice(0, MAX_SEARCH_CHARS + 1);
  return cut.slice(0, cut.lastIndexOf(" ")) || words.slice(0, MAX_SEARCH_CHARS);
}

/**
 * The relay decides which posts are close enough. This splits them into those that say the
 * same thing as the message (ignoring "Fwd:", case and extra spaces) and those that don't,
 * keeping both: a repost of a fake mustn't hide the department's denial.
 */
export async function groupMatches(
  query: string,
  events: Event[],
  handles: Handles = new Map(),
): Promise<Pick<VerificationResult, "exact" | "near">> {
  const wanted = normalizeForwardedText(query).toLowerCase();
  const exact: Event[] = [];
  const near: Event[] = [];
  for (const event of events) {
    const texts = [event.content, ...(await shownTexts(event, handles))];
    const same = texts.some((text) => normalizeForwardedText(text).toLowerCase() === wanted);
    (same ? exact : near).push(event);
  }
  return { exact, near };
}

/** Set aside the matches that have been deleted. */
async function checkDeleted(
  relay: Relay,
  matches: Pick<VerificationResult, "exact" | "near">,
): Promise<VerificationResult> {
  const deleted: Deleted[] = [];
  const stillThere = async (events: Event[]) => {
    const kept: Event[] = [];
    // One at a time: a relay limits how many subscriptions can be open.
    for (const event of events) {
      const status = await noticeStatus(relay, event);
      if (status.state === "unknown") {
        throw new Error("Couldn't check whether a match was deleted.");
      }
      if (status.state === "deleted") deleted.push({ event, at: status.at });
      else kept.push(event);
    }
    return kept;
  };
  const exact = await stillThere(matches.exact);
  const near = await stillThere(matches.near);
  const status = exact.length
    ? "exact"
    : near.length
      ? "near"
      : deleted.length
        ? "deleted"
        : "none";
  return { status, exact, near, deleted };
}

/**
 * Ask the relay for posts matching the message. `officials` are also asked for on their own,
 * so that many reposts of a fake can't push their post past the limit.
 */
export function verifyClaim(
  relay: Relay,
  query: string,
  officials: string[] = [],
  handles: Handles = new Map(),
): Promise<VerificationResult> {
  if (!hasSearchableWords(query)) {
    return Promise.resolve({ status: "empty", exact: [], near: [], deleted: [] });
  }
  if (!relay.connected) {
    return Promise.reject(new Error("Relay is offline — couldn't check this message."));
  }

  const search: Filter = { kinds: FEED_KINDS, search: searchText(query), limit: 20 };
  const filters = officials.length ? [search, { ...search, authors: officials }] : [search];

  return new Promise((resolve, reject) => {
    const events: Event[] = [];
    let settled = false;
    let subscription: { close: () => void } | null = null;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      subscription?.close();
      reject(new Error("Search timed out — couldn't check this message."));
    }, SEARCH_TIMEOUT_MS);

    subscription = relay.subscribe(filters, {
      eoseTimeout: SEARCH_TIMEOUT_MS + 2_000,
      onevent(event) {
        events.push(event);
      },
      oneose() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        subscription?.close();
        if (!relay.connected) {
          reject(new Error("Connection lost — couldn't check this message."));
          return;
        }
        groupMatches(query, events, handles)
          .then((matches) => checkDeleted(relay, matches))
          .then(resolve, reject);
      },
      onclose(reason) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(reason || "Search closed before finishing."));
      },
    });
  });
}
