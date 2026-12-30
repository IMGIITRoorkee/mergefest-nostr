import { protectedRanges } from "./mentions";

const pattern =
  /(?:https?:\/\/|www\.)\S+|(?<![\p{L}\p{M}\p{N}_#/])#([\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*)/giu;

export function splitHashtags(content: string) {
  const parts: { text: string; tag?: string }[] = [];
  const ranges = protectedRanges(content);
  let start = 0;
  for (const match of content.matchAll(pattern)) {
    if (!match[1] || ranges.some((range) => match.index >= range.start && match.index < range.end))
      continue;
    if (match.index > start) parts.push({ text: content.slice(start, match.index) });
    parts.push({ text: match[0], tag: match[1].toLowerCase() });
    start = match.index + match[0].length;
  }
  if (start < content.length) parts.push({ text: content.slice(start) });
  return parts;
}

export function hashtagTags(content: string): string[][] {
  const tags = new Set<string>();
  for (const { tag } of splitHashtags(content)) {
    if (tag) tags.add(tag);
  }
  return Array.from(tags, (tag) => ["t", tag]);
}
