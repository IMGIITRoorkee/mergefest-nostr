import { nip19 } from "nostr-tools";
import type { Handles } from "../lib/handles";
import { shortKey } from "../lib/keys";
import { splitReferences } from "../lib/mentions";
import { splitHashtags } from "../lib/hashtags";
import { splitLinks } from "../lib/links";

function LinkedText({ content }: { content: string }) {
  return (
    <>
      {splitHashtags(content).map(({ text, tag }, index) =>
        tag ? (
          <a key={index} className="hashtag" href={"?tag=" + encodeURIComponent(tag)}>
            {text}
          </a>
        ) : (
          splitLinks(text).map((part, index1) =>
            part.href ? (
              <a
                className="clickableLink"
                key={`${index}-${index1}`}
                href={part.href}
                title={part.href}
                target="_blank"
                rel="noopener noreferrer"
              >
                {part.text}
              </a>
            ) : (
              part.text
            ),
          )
        ),
      )}
    </>
  );
}

export function TextContent({ content, handles }: { content: string; handles?: Handles }) {
  return (
    <p className="post-content">
      {splitReferences(content).flatMap(({ text, reference }, part) =>
        reference ? (
          <a
            key={`ref-${part}`}
            className={
              reference.type === "event"
                ? "event-reference"
                : handles?.has(reference.key)
                  ? "mention"
                  : "mention unknown"
            }
            href={`nostr:${reference.text.replace(/^nostr:/i, "")}`}
            title={
              reference.type === "profile" && !handles?.has(reference.key)
                ? `Not a member: ${reference.key}`
                : reference.key
            }
          >
            {reference.type === "event"
              ? `${nip19.noteEncode(reference.key).slice(0, 11)}…${nip19.noteEncode(reference.key).slice(-4)}`
              : handles?.has(reference.key)
                ? `@${handles.get(reference.key)}`
                : shortKey(reference.key)}
          </a>
        ) : (
          <LinkedText key={part} content={text} />
        ),
      )}
    </p>
  );
}
