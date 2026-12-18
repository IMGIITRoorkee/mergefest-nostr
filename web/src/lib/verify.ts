import type { Event, Filter, Relay } from "nostr-tools";

export type MatchKind = "exact" | "near" | "none";
export type VerificationStatus = MatchKind | "empty";

export type VerificationResult = {
  status: VerificationStatus;
  exact: Event[];
  near: Event[];
};

const FORWARD_PREFIX = /^(?:fwd|fw|forwarded)\s*:\s*/i;
const WORD_RE = /[\p{L}\p{M}\p{N}]+/gu;
const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "with",
]);

const SEARCH_TIMEOUT_MS = 8_000;

/** Strip leading "Fwd:" / "FW:" prefixes and collapse extra whitespace. */
export function normalizeForwardedText(text: string): string {
  let cleaned = text.trim();
  while (FORWARD_PREFIX.test(cleaned)) {
    cleaned = cleaned.replace(FORWARD_PREFIX, "").trim();
  }
  return cleaned.replace(/\s+/g, " ");
}

function normalizeWord(word: string): string {
  return word
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC");
}

function porterStem(word: string): string {
  if (word.length < 3 || !/^[a-z]+$/.test(word)) return word;

  const c = "[^aeiou]";
  const v = "[aeiouy]";
  const C = `${c}[^aeiouy]*`;
  const V = `${v}[aeiou]*`;
  const mgr0 = new RegExp(`^(${C})?${V}${C}`);
  const meq1 = new RegExp(`^(${C})?${V}${C}(${V})?$`);
  const mgr1 = new RegExp(`^(${C})?${V}${C}${V}${C}`);
  const sV = new RegExp(`^(${C})?${v}`);

  let w = word;
  const first = w[0];
  if (first === "y") w = "Y" + w.slice(1);

  if (w.endsWith("sses")) w = w.slice(0, -2);
  else if (w.endsWith("ies")) w = w.slice(0, -2);
  else if (!w.endsWith("ss") && w.endsWith("s")) w = w.slice(0, -1);

  const step1b = /^(.*?)eed$/;
  if (step1b.test(w)) {
    const stem = w.slice(0, -3);
    if (mgr0.test(stem)) w = w.slice(0, -1);
  } else {
    let did1b = false;
    for (const suffix of ["ed", "ing"]) {
      if (w.endsWith(suffix)) {
        const stem = w.slice(0, -suffix.length);
        if (sV.test(stem)) {
          w = stem;
          did1b = true;
          break;
        }
      }
    }
    if (did1b) {
      if (/(?:at|bl|iz)$/.test(w)) w += "e";
      else if (/([^aeiouylsz])\1$/.test(w)) w = w.slice(0, -1);
      else if (new RegExp(`^${C}${v}[^aeiouwxy]$`).test(w)) w += "e";
    }
  }

  if (w.endsWith("y")) {
    const stem = w.slice(0, -1);
    if (sV.test(stem)) w = stem + "i";
  }

  const step2: Array<[string, string]> = [
    ["ational", "ate"],
    ["tional", "tion"],
    ["enci", "ence"],
    ["anci", "ance"],
    ["izer", "ize"],
    ["bli", "ble"],
    ["alli", "al"],
    ["entli", "ent"],
    ["eli", "e"],
    ["ousli", "ous"],
    ["ization", "ize"],
    ["ation", "ate"],
    ["ator", "ate"],
    ["alism", "al"],
    ["iveness", "ive"],
    ["fulness", "ful"],
    ["ousness", "ous"],
    ["aliti", "al"],
    ["iviti", "ive"],
    ["biliti", "ble"],
    ["logi", "log"],
  ];
  for (const [suffix, repl] of step2) {
    if (w.endsWith(suffix)) {
      const stem = w.slice(0, -suffix.length);
      if (mgr0.test(stem)) w = stem + repl;
      break;
    }
  }

  const step3: Array<[string, string]> = [
    ["icate", "ic"],
    ["ative", ""],
    ["alize", "al"],
    ["iciti", "ic"],
    ["ical", "ic"],
    ["ful", ""],
    ["ness", ""],
  ];
  for (const [suffix, repl] of step3) {
    if (w.endsWith(suffix)) {
      const stem = w.slice(0, -suffix.length);
      if (mgr0.test(stem)) w = stem + repl;
      break;
    }
  }

  const step4 = [
    "al",
    "ance",
    "ence",
    "er",
    "ic",
    "able",
    "ible",
    "ant",
    "ement",
    "ment",
    "ent",
    "ou",
    "ism",
    "ate",
    "iti",
    "ous",
    "ive",
    "ize",
  ];
  let matched4 = false;
  for (const suffix of step4) {
    if (w.endsWith(suffix)) {
      const stem = w.slice(0, -suffix.length);
      if (mgr1.test(stem)) w = stem;
      matched4 = true;
      break;
    }
  }
  if (!matched4 && w.endsWith("ion")) {
    const stem = w.slice(0, -3);
    if (mgr1.test(stem) && /[st]$/.test(stem)) w = stem;
  }

  if (w.endsWith("e")) {
    const stem = w.slice(0, -1);
    if (mgr1.test(stem) || (meq1.test(stem) && !new RegExp(`^${C}${v}[^aeiouwxy]$`).test(stem))) {
      w = stem;
    }
  }
  if (w.endsWith("ll") && mgr1.test(w.slice(0, -1))) w = w.slice(0, -1);

  if (first === "y") w = "y" + w.slice(1);
  return w;
}

function allStemmedTokens(text: string): string[] {
  const raw = text.match(WORD_RE) ?? [];
  return raw.map((w) => porterStem(normalizeWord(w)));
}

/** Extract deduplicated meaningful stemmed tokens for searching. */
export function searchTokens(text: string): string[] {
  const normalized = normalizeForwardedText(text);
  const raw = normalized.match(WORD_RE) ?? [];
  const meaningful = raw.map(normalizeWord).filter((w) => !STOPWORDS.has(w));
  if (meaningful.length === 0) return [];
  return Array.from(new Set(meaningful.map(porterStem)));
}

function requiredSearchHits(tokenCount: number): number {
  if (tokenCount <= 0) return 0;
  if (tokenCount <= 2) return tokenCount;
  if (tokenCount === 3) return 2;
  if (tokenCount === 4) return 3;
  return Math.max(3, Math.ceil(tokenCount / 2));
}

/**
 * Classify how well a signed post matches a pasted forward:
 * - "exact": identical after stripping forwarding prefixes, extra spaces, and case
 * - "near": shares enough meaningful tokens, but wording differs
 * - "none": unrelated or no searchable words
 */
export function classifyMatch(query: string, eventContent: string): MatchKind {
  const normalizedQuery = normalizeForwardedText(query);
  if (!normalizedQuery) return "none";

  const normalizedContent = eventContent.trim().replace(/\s+/g, " ");
  if (normalizedQuery.toLowerCase() === normalizedContent.toLowerCase()) {
    return "exact";
  }

  const queryTokens = searchTokens(normalizedQuery);
  if (queryTokens.length === 0) return "none";

  const contentTokens = new Set(allStemmedTokens(eventContent));
  if (contentTokens.size === 0) return "none";

  let hits = 0;
  for (const token of queryTokens) {
    if (contentTokens.has(token)) hits += 1;
  }

  return hits >= requiredSearchHits(queryTokens.length) ? "near" : "none";
}

/**
 * Group relay candidates into exact and near matches without hiding related posts
 * when an exact match exists (e.g. a student repost plus the department denial).
 */
export function evaluateCandidates(query: string, events: Event[]): VerificationResult {
  if (searchTokens(query).length === 0) {
    return { status: "empty", exact: [], near: [] };
  }

  const exact: Event[] = [];
  const near: Event[] = [];
  for (const event of events) {
    const kind = classifyMatch(query, event.content);
    if (kind === "exact") exact.push(event);
    else if (kind === "near") near.push(event);
  }

  if (exact.length > 0) return { status: "exact", exact, near };
  if (near.length > 0) return { status: "near", exact: [], near };
  return { status: "none", exact: [], near: [] };
}

/** Query the relay using NIP-50 search and classify any returned posts. */
export function verifyClaim(relay: Relay, query: string): Promise<VerificationResult> {
  if (searchTokens(query).length === 0) {
    return Promise.resolve({ status: "empty", exact: [], near: [] });
  }
  if (!relay.connected) {
    return Promise.reject(new Error("Relay is offline — couldn't check this message."));
  }

  const normalized = normalizeForwardedText(query);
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

    const filter: Filter = { kinds: [1], search: normalized, limit: 20 };
    subscription = relay.subscribe([filter], {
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
        resolve(evaluateCandidates(query, events));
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
