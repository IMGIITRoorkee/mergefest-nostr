import { useState } from "react";
import type { Event, Relay } from "nostr-tools";
import { reasons, signReport } from "../lib/reports";

type Props = { post: Event; relay: Relay; secretKey: Uint8Array; label?: string };

/** Report a post, a profile (kind 0) or a calendar event to the admins. */
export function Report({ post, relay, secretKey, label = "Report" }: Props) {
  const [state, setState] = useState<"closed" | "open" | "sending" | "sent" | "failed">("closed");
  const [reason, setReason] = useState<keyof typeof reasons>("spam");

  async function send() {
    setState("sending");
    try {
      await relay.publish(signReport(post, reason, secretKey));
      setState("sent");
    } catch {
      setState("failed");
    }
  }

  if (state === "sent") return <small role="status">Report sent to admins</small>;
  if (state === "closed")
    return (
      <button className="link report" onClick={() => setState("open")}>
        {label}
      </button>
    );
  return (
    <div className="report-actions">
      <select
        aria-label="Report reason"
        disabled={state === "sending"}
        value={reason}
        onChange={(e) => setReason(e.target.value as keyof typeof reasons)}
      >
        {Object.entries(reasons).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
      <button disabled={state === "sending"} onClick={send}>
        {state === "sending" ? "Sending…" : "Send report"}
      </button>
      <button className="link" disabled={state === "sending"} onClick={() => setState("closed")}>
        Cancel
      </button>
      {state === "failed" && (
        <span role="alert" className="error">
          Couldn’t send report. Try again.
        </span>
      )}
    </div>
  );
}
