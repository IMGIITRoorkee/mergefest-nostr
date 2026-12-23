import { lazy, Suspense, useState, type FormEvent } from "react";
import { finalizeEvent, type Event } from "nostr-tools";
import { bytesToHex } from "nostr-tools/utils";
import { MAX_NOTICE_BYTES, noticeBytes, noticeTag, noticeTemplate } from "../lib/notices";

const NoticeMarkdown = lazy(() => import("./NoticeMarkdown"));

export type NoticeEditor = {
  secretKey: Uint8Array;
  connected: boolean;
  publish: (event: Event) => Promise<unknown>;
};

type FormProps = NoticeEditor & {
  previous?: Event;
  hidden?: boolean;
  onDone: () => void;
};

function NoticeText({ content, excerpt = false }: { content: string; excerpt?: boolean }) {
  return (
    <Suspense fallback={<span className="muted">Loading notice…</span>}>
      <NoticeMarkdown content={content} excerpt={excerpt} />
    </Suspense>
  );
}

export function NoticeForm({ previous, hidden, secretKey, connected, publish, onDone }: FormProps) {
  const [title, setTitle] = useState(previous ? noticeTag(previous, "title") : "");
  const [summary, setSummary] = useState(previous ? noticeTag(previous, "summary") : "");
  const [content, setContent] = useState(previous?.content ?? "");
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  if (hidden) return null;

  const draft = { title, summary, content };
  const bytes = noticeBytes(noticeTemplate(draft, "0".repeat(32), previous));
  const tooLarge = bytes > MAX_NOTICE_BYTES;
  const disabled = sending || !connected || tooLarge || !title.trim() || !content.trim();

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (disabled) return;
    setSending(true);
    setError("");
    try {
      const id = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
      const template = noticeTemplate(draft, id, previous);
      await publish(finalizeEvent(template, secretKey));
      setTitle("");
      setSummary("");
      setContent("");
      setPreview(false);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <form className="notice-form" onSubmit={submit}>
      <div className="notice-actions">
        <button
          type="button"
          className="link"
          aria-pressed={!preview}
          onClick={() => setPreview(false)}
        >
          Write
        </button>
        <button
          type="button"
          className="link"
          aria-pressed={preview}
          onClick={() => setPreview(true)}
        >
          Preview
        </button>
      </div>
      {preview ? (
        <div className="notice-preview">
          <h2>{title.trim() || "Untitled notice"}</h2>
          {summary.trim() && <p>{summary.trim()}</p>}
          {content.trim() ? (
            <NoticeText content={content} />
          ) : (
            <p className="muted">Write a notice to preview it.</p>
          )}
        </div>
      ) : (
        <>
          <label>
            Title
            <input
              value={title}
              disabled={sending}
              onChange={(e) => setTitle(e.target.value)}
              required
            />
          </label>
          <label>
            Summary (optional)
            <input
              value={summary}
              disabled={sending}
              onChange={(e) => setSummary(e.target.value)}
            />
          </label>
          <label>
            Notice (Markdown)
            <textarea
              rows={7}
              value={content}
              disabled={sending}
              onChange={(e) => setContent(e.target.value)}
              required
              placeholder="Use ## for headings, - for lists and **bold** for emphasis."
            />
          </label>
        </>
      )}
      <div className="composer-footer">
        <small className={tooLarge ? "error" : "muted"}>
          {bytes.toLocaleString("en-US")} bytes / 64 KiB including signature
        </small>
        {previous && (
          <button type="button" className="link" disabled={sending} onClick={onDone}>
            Cancel
          </button>
        )}
        <button type="submit" disabled={disabled}>
          {sending ? "Saving…" : previous ? "Save changes" : "Publish notice"}
        </button>
      </div>
      {!connected && <p className="muted">You’re offline. Reconnect to publish.</p>}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  );
}

export function LongNotice({ event, editor }: { event: Event; editor?: NoticeEditor }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  if (editing && editor)
    return (
      <NoticeForm key={event.id} {...editor} previous={event} onDone={() => setEditing(false)} />
    );
  const summary = noticeTag(event, "summary").trim();
  return (
    <div className="long-notice">
      <h2>{noticeTag(event, "title").trim() || "Untitled notice"}</h2>
      {summary && <p>{summary}</p>}
      {(open || !summary) && <NoticeText content={event.content} excerpt={!open} />}
      <div className="notice-actions">
        <button className="link" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Read full notice"}
        </button>
        {editor && (
          <button type="button" className="link" onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
      </div>
    </div>
  );
}
