import { useState } from "react";
import type { Status } from "../lib/relay";

const WORDS: Record<Status, string> = {
  connected: "Connected to the relay",
  connecting: "Connecting to the relay…",
  disconnected: "Disconnected from the relay",
};

/** A coloured dot for the connection, with words in a tooltip and for screen readers. */
export function ConnectionStatus({ status }: { status: Status }) {
  // Each retry goes disconnected -> connecting -> disconnected. Skipping "connecting" here
  // keeps the announced text the same through all of them, so a screen reader only speaks
  // when the connection is really lost or back.
  const [announced, setAnnounced] = useState<Status | null>(null);
  if (status !== "connecting" && status !== announced) setAnnounced(status);

  return (
    <>
      <span
        className={`status-dot ${status}`}
        role="img"
        aria-label={WORDS[status]}
        title={WORDS[status]}
      />
      <span className="visually-hidden" role="status">
        {announced && WORDS[announced]}
      </span>
    </>
  );
}
