import type { Event } from "nostr-tools";
import type { PublishStatus } from "../lib/pool";
import { usePostStatus } from "../lib/postStatus";

const LABELS: Record<PublishStatus, string> = {
  sending: "sending…",
  accepted: "accepted",
  refused: "refused",
  timeout: "no answer",
  offline: "offline",
};

const ICONS: Record<PublishStatus, string> = {
  sending: "…",
  accepted: "✓",
  refused: "✗",
  timeout: "?",
  offline: "✗",
};

/** "Sent to 2 of 3 relays", with each relay's answer and a retry for the ones that failed. */
export function RelayStatus({
  event,
  onRetry,
}: {
  event: Event;
  onRetry?: (event: Event, urls: string[]) => void;
}) {
  const results = usePostStatus(event.id);
  if (!results) return null;
  const entries = Object.entries(results);
  const accepted = entries.filter(([, r]) => r.status === "accepted").length;
  const failed = entries
    .filter(([, r]) => r.status !== "accepted" && r.status !== "sending")
    .map(([url]) => url);

  return (
    <details className="relay-status">
      <summary>
        Sent to {accepted} of {entries.length} {entries.length === 1 ? "relay" : "relays"}
      </summary>
      <ul>
        {entries.map(([url, result]) => (
          <li key={url} className={`relay-${result.status}`}>
            <span aria-hidden="true">{ICONS[result.status]}</span> {url}: {LABELS[result.status]}
            {result.message ? ` (${result.message})` : ""}
          </li>
        ))}
      </ul>
      {onRetry && failed.length > 0 && (
        <button type="button" className="link" onClick={() => onRetry(event, failed)}>
          Retry {failed.length === 1 ? "the failed relay" : `the ${failed.length} failed relays`}
        </button>
      )}
    </details>
  );
}
