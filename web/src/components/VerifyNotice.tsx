import { lazy, Suspense, useEffect, useState } from "react";
import { nip19, type Event } from "nostr-tools";
import { checkNotice, type NoticeCheck } from "../lib/checkNotice";
import { fetchHandles, fetchRoles } from "../lib/handles";
import { readHash, shortCode, type ScannedCode } from "../lib/noticeCode";
import { NOTICE_KIND } from "../lib/events";
import {
  fetchLongNotice,
  fetchNotice,
  noticeStatus,
  type NoticeStatus,
  type Subscriber,
} from "../lib/noticeLookup";
import { noticeTag } from "../lib/notices";
import { formatFullTime } from "../lib/posts";
import { roleLabel } from "../lib/roleLabel";
import { loadSavedHandles, loadSavedRoles } from "../lib/savedMembers";

const NoticeMarkdown = lazy(() => import("./NoticeMarkdown"));

type Props = {
  hash: string;
  /** The relay, when connected. Without it everything is checked offline. */
  relay: Subscriber | null;
  onDone: () => void;
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long to wait for a fresh member list before falling back to the saved one. */
export const LIST_TIMEOUT_MS = 6000;

function listAge(fetchedAt: number, now = Date.now()): string {
  const days = Math.floor((now - fetchedAt) / DAY_MS);
  if (days <= 0) return "today";
  return days === 1 ? "yesterday" : `${days} days ago`;
}

function listDate(fetchedAt: number): string {
  return new Date(fetchedAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

/** The page a scanned notice code opens: Real, Not valid or Can't tell, and the signed text. */
export function VerifyNotice({ hash, relay, onDone }: Props) {
  const [read, setRead] = useState<{ hash: string; code: ScannedCode } | null>(null);
  const [lists, setLists] = useState(() => ({
    handles: loadSavedHandles(),
    roles: loadSavedRoles(),
  }));
  const [lookup, setLookup] = useState<{ hash: string; event: Event | null | undefined } | null>(
    null,
  );
  const [found, setFound] = useState<{ id: string; status: NoticeStatus } | null>(null);

  useEffect(() => {
    let cancelled = false;
    readHash(hash).then((code) => {
      if (!cancelled) setRead({ hash, code });
    });
    return () => {
      cancelled = true;
    };
  }, [hash]);
  const scanned = read?.hash === hash ? read.code : null;

  // With internet, get who's who fresh before showing anything, so a key removed or banned
  // since the last visit never shows as Real, even for a moment. Each fetch also saves the
  // list for next time. Offline, or if the server doesn't answer in time, use the saved list.
  const [refreshing, setRefreshing] = useState(() => navigator.onLine);
  useEffect(() => {
    if (!navigator.onLine) return;
    let cancelled = false;
    const timeout = new Promise((resolve) => setTimeout(resolve, LIST_TIMEOUT_MS));
    Promise.race([Promise.allSettled([fetchHandles(), fetchRoles()]), timeout]).then(() => {
      if (cancelled) return;
      setLists({ handles: loadSavedHandles(), roles: loadSavedRoles() });
      setRefreshing(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // A code without the text: ask the relay for the notice.
  useEffect(() => {
    if (!relay || !scanned) return;
    let request: Promise<Event | null | undefined>;
    if (scanned.type === "id" && scanned.id) request = fetchNotice(relay, scanned.id);
    else if (scanned.type === "address" && scanned.printed) {
      request = fetchLongNotice(relay, scanned.printed);
    } else return;
    let cancelled = false;
    request.then((event) => {
      if (!cancelled) setLookup({ hash, event });
    });
    return () => {
      cancelled = true;
    };
  }, [hash, scanned, relay]);
  const looked = lookup?.hash === hash ? lookup : null;
  const printed = scanned?.type === "address" ? scanned.printed : null;

  let check: NoticeCheck | null = null;
  let missingFromRelay = false;
  if (scanned?.type === "full") {
    check = checkNotice(scanned.event, lists.handles, lists.roles);
  } else if (scanned?.type === "id" || scanned?.type === "address") {
    if (!(scanned.type === "id" ? scanned.id : scanned.printed)) check = { verdict: "not-valid" };
    else if (!relay || (looked && looked.event === undefined)) {
      check = { verdict: "cant-tell", reason: "needs-internet" };
    } else if (looked?.event) {
      check = checkNotice(looked.event, lists.handles, lists.roles);
    } else if (looked) {
      check = { verdict: "cant-tell", reason: "needs-internet" };
      missingFromRelay = true;
    }
  } else if (scanned?.type === "none") {
    check = { verdict: "not-valid" };
  }

  // With internet, also ask whether the notice is still there or its author deleted it.
  const event = check && check.verdict !== "not-valid" ? check.event : undefined;
  useEffect(() => {
    if (!event || !relay) return;
    let cancelled = false;
    noticeStatus(relay, event).then((status) => {
      if (!cancelled) setFound({ id: event.id, status });
    });
    return () => {
      cancelled = true;
    };
  }, [event, relay]);
  const status: NoticeStatus =
    event && relay && found?.id === event.id ? found.status : { state: "unknown" };

  // Edited: either the relay only has a newer version than the paper's, or it says there is one.
  const showsNewer = !!printed && !!event && event.id !== printed.id;
  const editedAt = showsNewer
    ? event.created_at
    : status.state === "edited"
      ? status.at
      : undefined;

  if (!check || refreshing) {
    return (
      <section className="verify" aria-busy="true">
        <p>Checking…</p>
      </section>
    );
  }

  return (
    <section className="verify">
      <Result
        check={check}
        status={status}
        editedAt={editedAt}
        missingFromRelay={missingFromRelay}
      />

      {event && (
        <div className="verify-signed">
          <p className="verify-compare">
            {showsNewer
              ? "This is the current version. The paper shows an earlier one."
              : "Check that this matches the paper. If it doesn't, the paper was changed."}
          </p>
          {event.kind === NOTICE_KIND ? (
            <blockquote className="verify-text verify-notice">
              <h3>{noticeTag(event, "title").trim() || "Untitled notice"}</h3>
              <Suspense fallback={<p className="muted">Loading notice…</p>}>
                <NoticeMarkdown content={event.content} />
              </Suspense>
            </blockquote>
          ) : (
            <blockquote className="verify-text">{event.content}</blockquote>
          )}
          <p className="verify-meta">
            Posted {formatFullTime(event.created_at)} · Code{" "}
            <span className="verify-code">{shortCode(printed?.id ?? event.id)}</span>
          </p>
        </div>
      )}

      <div className="verify-notes">
        {lists.handles && (
          <p>
            Member list on this phone: updated {listAge(lists.handles.fetchedAt)} (
            {listDate(lists.handles.fetchedAt)}).
          </p>
        )}
        {event && !relay && (
          <p>Checked offline. This can't show whether the notice was later removed.</p>
        )}
      </div>

      <button type="button" onClick={onDone}>
        Open Chaupal
      </button>
    </section>
  );
}

function signerLine(handle: string, role?: Parameters<typeof roleLabel>[0]) {
  return role ? `@${handle} (${roleLabel(role)})` : `@${handle}`;
}

function Result({
  check,
  status,
  editedAt,
  missingFromRelay,
}: {
  check: NoticeCheck;
  status: NoticeStatus;
  editedAt?: number;
  missingFromRelay: boolean;
}) {
  if (check.verdict === "not-valid") {
    return (
      <div className="verdict verdict-bad" role="status">
        <h2>
          <span aria-hidden="true">✕ </span>Not valid
        </h2>
        <p>This code wasn't signed by anyone, or it was changed. Don't trust this notice.</p>
      </div>
    );
  }

  if (check.verdict === "real") {
    const signer = signerLine(check.handle, check.role);
    // Before the relay's answer: it no longer sends an expired notice, which looks like a removal.
    if (check.expiredAt !== undefined) {
      return (
        <div className="verdict verdict-warn" role="status">
          <h2>
            <span aria-hidden="true">! </span>Real, but expired
          </h2>
          <p>
            Signed by {signer}. This notice expired on {formatFullTime(check.expiredAt)}.
          </p>
        </div>
      );
    }
    if (status.state === "deleted") {
      return (
        <div className="verdict verdict-warn" role="status">
          <h2>
            <span aria-hidden="true">! </span>Real, but deleted
          </h2>
          <p>
            Signed by {signer}, who deleted this notice on {formatFullTime(status.at)}.
          </p>
        </div>
      );
    }
    if (editedAt !== undefined) {
      return (
        <div className="verdict verdict-warn" role="status">
          <h2>
            <span aria-hidden="true">! </span>Real, but edited since
          </h2>
          <p>
            Signed by {signer}, who edited this notice on {formatFullTime(editedAt)}.
          </p>
        </div>
      );
    }
    if (status.state === "missing") {
      return (
        <div className="verdict verdict-warn" role="status">
          <h2>
            <span aria-hidden="true">! </span>Real, but no longer on Chaupal
          </h2>
          <p>
            Signed by {signer}. This notice is no longer on Chaupal. It may have been removed by
            moderators.
          </p>
        </div>
      );
    }
    return (
      <div className="verdict verdict-good" role="status">
        <h2>
          <span aria-hidden="true">✓ </span>Real
        </h2>
        <p>
          Signed by {signer} on {formatFullTime(check.event.created_at)}.
        </p>
      </div>
    );
  }

  let detail: string;
  switch (check.reason) {
    case "no-list":
      detail =
        "This phone doesn't know who's who yet. Open Chaupal once in this browser with internet, then scan again.";
      break;
    case "old-list":
      detail = check.handle
        ? `This key belonged to @${check.handle} on ${listDate(check.listFetchedAt!)}, but that list is too old to trust. Connect to the internet and scan again.`
        : `This phone's member list is from ${listDate(check.listFetchedAt!)}, too old to trust. Connect to the internet and scan again.`;
      break;
    case "unknown-key":
      detail = `Signed by a key that isn't a Chaupal member (as of ${listDate(check.listFetchedAt!)}): ${nip19.npubEncode(check.event!.pubkey)}`;
      break;
    case "not-a-post":
      detail = "This code is signed, but it isn't a Chaupal post.";
      break;
    case "needs-internet":
      detail = missingFromRelay
        ? "This notice isn't on Chaupal. It may have expired, or been deleted or removed by moderators."
        : "This notice was too long to fit in the code, so checking it needs internet. Connect and scan again.";
      break;
  }

  return (
    <div className="verdict verdict-unknown" role="status">
      <h2>
        <span aria-hidden="true">? </span>Can't tell
      </h2>
      <p>{detail}</p>
    </div>
  );
}
