import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { Event } from "nostr-tools";
import { NOTICE_KIND } from "./events";
import type { Handles } from "./handles";
import { shortKey } from "./keys";
import { splitReferences } from "./mentions";
import { noticeTag } from "./notices";

/** A post's text as a reader would copy it from the page, which isn't always how it's stored. */
export async function shownTexts(event: Event, handles: Handles): Promise<string[]> {
  if (event.kind !== NOTICE_KIND) {
    const text = splitReferences(event.content).map(({ text, reference }) =>
      reference?.type === "profile"
        ? handles.has(reference.key)
          ? `@${handles.get(reference.key)}`
          : shortKey(reference.key)
        : text,
    );
    return [text.join("")];
  }

  // Rendered off the page and read back, so it matches the page whatever the Markdown is.
  const { default: NoticeMarkdown } = await import("../components/NoticeMarkdown");
  const box = document.createElement("div");
  const root = createRoot(box);
  flushSync(() => root.render(createElement(NoticeMarkdown, { content: event.content })));
  const body = box.textContent ?? "";
  root.unmount();
  // With or without the heading above it.
  return [body, `${noticeTag(event, "title")} ${body}`];
}
