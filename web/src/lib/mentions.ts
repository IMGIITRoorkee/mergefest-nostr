import { nip19 } from "nostr-tools";

const protectedText = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+|[^\s<>()[\]]+@[^\s<>()[\]]+/giu;

export function protectedRanges(text: string) {
  return Array.from(text.matchAll(protectedText), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

export type Reference = { text: string; key: string; type: "profile" | "event" };

export function splitReferences(content: string): { text: string; reference?: Reference }[] {
  const parts: { text: string; reference?: Reference }[] = [];
  const ranges = protectedRanges(content);
  const pattern =
    /(?<![\p{L}\p{M}\p{N}_:/@])(?:nostr:)?(?:npub1|nprofile1|note1|nevent1)[\p{L}\p{M}\p{N}_]+/giu;
  let start = 0;
  for (const match of content.matchAll(pattern)) {
    if (ranges.some((range) => match.index >= range.start && match.index < range.end)) continue;
    try {
      const decoded = nip19.decode(match[0].replace(/^nostr:/i, ""));
      let reference: Reference;
      if (decoded.type === "npub" || decoded.type === "nprofile") {
        reference = {
          text: match[0],
          key: decoded.type === "npub" ? decoded.data : decoded.data.pubkey,
          type: "profile",
        };
      } else if (decoded.type === "note" || decoded.type === "nevent") {
        reference = {
          text: match[0],
          key: decoded.type === "note" ? decoded.data : decoded.data.id,
          type: "event",
        };
      } else continue;
      if (!/^[0-9a-f]{64}$/.test(reference.key)) continue;
      if (match.index > start) parts.push({ text: content.slice(start, match.index) });
      parts.push({ text: match[0], reference });
      start = match.index + match[0].length;
    } catch {
      continue;
    }
  }
  if (start < content.length) parts.push({ text: content.slice(start) });
  return parts;
}

export function mentionTags(content: string, existing: string[][] = []): string[][] {
  const people = new Set(existing.filter(([name]) => name === "p").map((tag) => tag[1]));
  for (const { reference } of splitReferences(content)) {
    if (reference?.type === "profile") people.add(reference.key);
  }
  return [...existing.filter(([name]) => name !== "p"), ...Array.from(people, (key) => ["p", key])];
}

export function mentionQuery(text: string, caret: number) {
  const match = /(?:^|[\s([{])@([\p{L}\p{M}\p{N}_.-]*)$/u.exec(text.slice(0, caret));
  if (!match) return null;
  const start = caret - match[1].length - 1;
  if (protectedRanges(text).some((range) => start >= range.start && start < range.end)) return null;
  return { start, end: caret, query: match[1].normalize("NFC").toLowerCase() };
}
