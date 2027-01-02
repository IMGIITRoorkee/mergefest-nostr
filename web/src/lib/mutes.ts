// What your mute list hides. Reading and saving the list itself is in muteList.ts.
import type { Event } from "nostr-tools";

export type Mutes = {
  people: string[];
  words: string[];
  /** Whether you've muted this post's author or a word in it. Never true for your own posts. */
  hides: (event: Event) => boolean;
};

export const NOTHING_MUTED: Mutes = { people: [], words: [], hides: () => false };

// \b only knows English letters. In Hindi, vowel signs and the virama are marks (\p{M}), not
// letters, so without them "कर" would match inside "करना" and "राम" inside "रामू".
const WORD_CHARACTER = "\\p{L}\\p{M}\\p{N}_";

/**
 * The same word can be stored in different ways that look alike: क़ as one character or two,
 * a conjunct with an invisible joiner, or an emoji with a variation selector.
 */
function sameSpelling(text: string): string {
  return text
    .normalize("NFC")
    .replace(/([\p{L}\p{M}])[\u200c\u200d]+/gu, "$1")
    .replace(/\ufe0f/g, "");
}

/** A muted word as it's saved: NIP-51 wants lowercase. Empty if there's nothing to match. */
export function cleanWord(word: string): string {
  return sameSpelling(word).toLowerCase().trim().replace(/\s+/gu, " ");
}

/** Tests text for any of `words`: whole words only, in any case and any script. */
export function wordMatcher(words: readonly string[]): (text: string) => boolean {
  const patterns = words
    .map(cleanWord)
    .filter(Boolean)
    .map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&").replace(/ /g, "\\s+"));
  if (patterns.length === 0) return () => false;
  const any = new RegExp(
    `(?:^|[^${WORD_CHARACTER}])(?:${patterns.join("|")})(?![${WORD_CHARACTER}])`,
    "iu",
  );
  return (text) => any.test(sameSpelling(text));
}

// Notices, calendar events and polls keep some of the text you read in tags.
const TEXT_TAGS = new Set(["title", "name", "summary", "location"]);

function textOf(event: Event): string {
  const tagged = event.tags.map(([name, first, second]) =>
    TEXT_TAGS.has(name) ? first : name === "option" ? second : undefined,
  );
  return [event.content, ...tagged].filter(Boolean).join("\n");
}

export function createMutes(people: string[], words: string[], me: string): Mutes {
  const muted = new Set(people);
  const hasMutedWord = wordMatcher(words);
  return {
    people,
    words,
    hides: (event) =>
      event.pubkey !== me && (muted.has(event.pubkey) || hasMutedWord(textOf(event))),
  };
}
