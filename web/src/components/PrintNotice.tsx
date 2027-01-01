import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Event } from "nostr-tools";
import { noticeLink, shortCode, type NoticeLink } from "../lib/noticeCode";
import { formatFullTime } from "../lib/posts";
import { loadSavedRoles } from "../lib/savedMembers";
import { shortKey } from "../lib/keys";
import { MAX_UNIX_SECONDS, NOTICE_KIND } from "../lib/events";
import { noticeTag } from "../lib/notices";
import { expiresAt, isExpired } from "../lib/expiry";
import { roleLabel } from "../lib/roleLabel";
import { QrCode } from "./QrCode";

const NoticeMarkdown = lazy(() => import("./NoticeMarkdown"));

type Props = {
  event: Event;
  handle?: string;
  name?: string;
  onClose: () => void;
};

/**
 * A page for printing a post: the notice, who signed it, and a QR code that opens this site
 * and checks the signature. It's drawn over the app; when printing only this sheet shows.
 */
export function PrintNotice({ event, handle, name, onClose }: Props) {
  const [link, setLink] = useState<NoticeLink | null>(null);
  const [failed, setFailed] = useState(false);
  const printButton = useRef<HTMLButtonElement>(null);
  const role = loadSavedRoles()?.byKey[event.pubkey];

  useEffect(() => {
    let cancelled = false;
    noticeLink(event, window.location.origin)
      .then((made) => {
        if (!cancelled) setLink(made);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [event]);

  useEffect(() => {
    printButton.current?.focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    document.body.classList.add("printing-notice");
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("printing-notice");
    };
  }, [onClose]);

  const signer = handle ? `@${handle}` : shortKey(event.pubkey);
  const expires = expiresAt(event);
  const [openedAt] = useState(() => Date.now() / 1000);

  return createPortal(
    <div className="print-overlay" role="dialog" aria-modal="true" aria-label="Print this notice">
      <div className="print-toolbar">
        <button ref={printButton} type="button" onClick={() => window.print()} disabled={!link}>
          Print
        </button>
        <button type="button" className="link" onClick={onClose}>
          Close
        </button>
        {link && !link.offline && (
          <p className="print-warning" role="status">
            This notice is too long to check offline. The QR code will only work with internet.
          </p>
        )}
        {failed && (
          <p className="error" role="status">
            Couldn't make the QR code in this browser.
          </p>
        )}
      </div>

      <article className="print-sheet">
        <header className="print-header">
          <div>
            <strong className="print-name">{name || signer}</strong>
            <span className="print-signer">
              {name && signer}
              {role && ` · ${roleLabel(role)}`}
            </span>
          </div>
          <time dateTime={new Date(event.created_at * 1000).toISOString()}>
            {formatFullTime(event.created_at)}
          </time>
        </header>
        {event.kind === NOTICE_KIND ? (
          <div className="print-notice">
            <h2>{noticeTag(event, "title").trim() || "Untitled notice"}</h2>
            <Suspense fallback={<p>Loading notice…</p>}>
              <NoticeMarkdown content={event.content} />
            </Suspense>
          </div>
        ) : (
          <p className="print-content">{event.content}</p>
        )}
        {expires !== null && expires <= MAX_UNIX_SECONDS && (
          <p className="print-expiry">
            {isExpired(event, openedAt) ? "Expired" : "Expires"} on {formatFullTime(expires)}
          </p>
        )}
        <footer className="print-footer">
          {link && (
            <QrCode
              className="print-qr"
              text={link.url}
              label={`QR code to check this notice, code ${shortCode(event.id)}`}
            />
          )}
          <div className="print-how">
            <p>
              <strong>Is this real?</strong> Scan the code with your phone's camera. Chaupal opens
              and shows who signed this notice
              {link?.offline ? ", even with no internet" : ""}.
            </p>
            <p>Check that the text it shows matches this paper.</p>
            <p className="print-code">
              Code <span>{shortCode(event.id)}</span>
            </p>
          </div>
        </footer>
      </article>
    </div>,
    document.body,
  );
}
