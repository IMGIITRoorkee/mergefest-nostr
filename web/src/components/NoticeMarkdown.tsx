import Markdown from "react-markdown";

const formatting = [
  "p",
  "br",
  "hr",
  "strong",
  "em",
  "blockquote",
  "ul",
  "ol",
  "li",
  "code",
  "pre",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "a",
  "img",
];

function safeLink(raw: string) {
  if (!/^https?:\/\/[^/\\\s]/i.test(raw) || /[\s\\]/.test(raw)) return "";
  try {
    const url = new URL(raw);
    return url.username || url.password ? "" : url.href;
  } catch {
    return "";
  }
}

export default function NoticeMarkdown({
  content,
  excerpt = false,
}: {
  content: string;
  excerpt?: boolean;
}) {
  return (
    <div className={excerpt ? "notice-excerpt" : "notice-markdown"}>
      <Markdown
        skipHtml
        allowedElements={excerpt ? [] : formatting}
        unwrapDisallowed
        urlTransform={safeLink}
        components={{
          img: ({ alt }) => <span className="muted">{alt || "[Image omitted]"}</span>,
          a: ({ href, children }) =>
            href ? (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            ) : (
              <>{children}</>
            ),
        }}
      >
        {content}
      </Markdown>
    </div>
  );
}
