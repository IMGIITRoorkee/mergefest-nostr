const pattern = /(?<![\p{L}\p{M}\p{N}_#/])https?:\/\/[^\s<>"'\p{So}\p{Sk}\p{Sc}]+/giu;
const punctuation = ".,;:!?'’”…*]।॥}";
const maxLength = 50;

function trimEnd(link: string) {
  let end = link.length;
  while (end > 0) {
    const last = link[end - 1];
    if (last == ")") {
      const kept = link.slice(0, end);
      if (kept.split("(").length >= kept.split(last).length) break;
    } else if (!punctuation.includes(last)) {
      break;
    }
    end--;
  }
  return link.slice(0, end);
}

function linkLabel(link: string, url: URL) {
  if (link.length <= maxLength) return link;
  const full = url.origin + url.pathname + url.search + url.hash;
  const length = Math.max(maxLength, url.origin.length);
  return full.length > length ? full.slice(0, length) + "…" : full;
}

export function splitLinks(content: string) {
  const parts: { text: string; href?: string }[] = [];
  let start = 0;
  for (const match of content.matchAll(pattern)) {
    const link = trimEnd(match[0]);
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      continue;
    }
    const honest = link.toLowerCase().startsWith(`${url.protocol}//${url.host}`);
    const linktext = linkLabel(link, url);
    if (match.index > start) parts.push({ text: content.slice(start, match.index) });
    if (honest) {
      parts.push({ text: linktext, href: link });
    } else {
      parts.push({ text: linktext });
    }
    start = match.index + link.length;
  }
  if (start < content.length) parts.push({ text: content.slice(start) });
  return parts;
}
