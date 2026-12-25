import type { Event, EventTemplate } from "nostr-tools";
import { nowSeconds } from "./clock";
import { MAX_UNIX_SECONDS, NOTICE_KIND } from "./events";
import { hashtagTags } from "./hashtags";

export const MAX_NOTICE_BYTES = 64 * 1024;

export function noticeTag(event: Event, name: string) {
  return event.tags.find(([key]) => key === name)?.[1] ?? "";
}

export function publishedAt(event: Event) {
  const raw = noticeTag(event, "published_at");
  const time = Number(raw);
  return /^\d+$/.test(raw) && time <= Math.min(event.created_at, MAX_UNIX_SECONDS)
    ? time
    : event.created_at;
}

const managed = new Set(["d", "title", "summary", "published_at", "t"]);

export function noticeTemplate(
  draft: { title: string; summary: string; content: string },
  identifier: string,
  previous?: Event,
): EventTemplate {
  // Even a second save in the same second must win the relay's replacement rule.
  const created_at = Math.max(nowSeconds(), previous ? previous.created_at + 1 : 0);
  const title = draft.title.trim();
  const summary = draft.summary.trim();
  return {
    kind: NOTICE_KIND,
    created_at,
    content: draft.content,
    tags: [
      ["d", previous ? noticeTag(previous, "d") : identifier],
      ["title", title],
      ...(summary ? [["summary", summary]] : []),
      ["published_at", String(previous ? publishedAt(previous) : created_at)],
      ...hashtagTags([title, summary, draft.content].join("\n")),
      ...(previous?.tags.filter(([key]) => !managed.has(key)) ?? []),
    ],
  };
}

// The limit applies to the whole EVENT frame. Fixed-width hex fields let us
// count the exact UTF-8 bytes without signing on every keystroke.
export function noticeBytes(template: EventTemplate) {
  const hex = "0".repeat(64);
  const frame = ["EVENT", { ...template, id: hex, pubkey: hex, sig: hex + hex }];
  return new TextEncoder().encode(JSON.stringify(frame)).byteLength;
}
