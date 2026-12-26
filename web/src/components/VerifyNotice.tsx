import { useEffect, useState } from "react";
import { nip19, type Event } from "nostr-tools";
import { checkNotice, type NoticeCheck } from "../lib/checkNotice";
import { fetchHandles, fetchRoles } from "../lib/handles";
import { readHash, shortCode, type ScannedCode } from "../lib/noticeCode";
import { fetchNotice, noticeStatus, type NoticeStatus, type Subscriber } from "../lib/noticeLookup";
import { formatFullTime } from "../lib/posts";
import { roleLabel } from "../lib/roleLabel";
import { loadSavedHandles, loadSavedRoles } from "../lib/savedMembers";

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
  const [lookup, setLookup] = useState<{ id: string; event: Event | null | undefined } | null>(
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

  // A code with only the id: ask the relay for the notice.
  const idOnly = scanned?.type === "id" ? scanned.id : null;
  useEffect(() => {
    if (!idOnly || !relay) return;
    let cancelled = false;
    fetchNotice(relay, idOnly).then((event) => {
      if (!cancelled) setLookup({ id: idOnly, event });
    });
    return () => {
      cancelled = true;
    };
  }, [idOnly, relay]);
  const looked = idOnly && lookup?.id === idOnly ? lookup : null;

  let check: NoticeCheck | null = null;
  let missingFromRelay = false;
  if (scanned?.type === "full") {
    check = checkNotice(scanned.event, lists.handles, lists.roles);
  } else if (scanned?.type === "id") {
    if (!scanned.id) check = { verdict: "not-valid" };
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

  if (!check || refreshing) {
    return (
      <section className="verify" aria-busy="true">
        <p>Checking…</p>
      </section>
    );
  }

  return (
    <section className="verify">
      <Result check={check} status={status} missingFromRelay={missingFromRelay} />

      {event && (
        <div className="verify-signed">
          <p className="verify-compare">
            Check that this matches the paper. If it doesn't, the paper was changed.
          </p>
          <blockquote className="verify-text">{event.content}</blockquote>
          <p className="verify-meta">
            Posted {formatFullTime(event.created_at)} · Code{" "}
            <span className="verify-code">{shortCode(event.id)}</span>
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
  missingFromRelay,
}: {
  check: NoticeCheck;
  status: NoticeStatus;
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
