import { splitHashtags } from "../lib/hashtags";
import { splitLinks } from "../lib/links";

type Props = {
  content: string;
};

export function TextContent({ content }: Props) {
  return (
    <p className="post-content">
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
    </p>
  );
}
