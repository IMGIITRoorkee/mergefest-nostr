import { useState } from "react";
import type { Event } from "nostr-tools";
import { buildRepost } from "../lib/reposts";

type Props = {
  post: Event;
  relayUrl: string;
  secretKey: Uint8Array;
  publish: (event: Event) => Promise<unknown>;
};

export function RepostButton({ post, relayUrl, secretKey, publish }: Props) {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [error, setError] = useState("");

  async function repost() {
    setState("busy");
    setError("");
    try {
      await publish(buildRepost(post, relayUrl, secretKey));
      setState("done");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setState("idle");
    }
  }

  return (
    <>
      <button type="button" className="link" disabled={state !== "idle"} onClick={repost}>
        {state === "done" ? "Reposted" : "Repost"}
      </button>
      {error && <span className="error">{error}</span>}
    </>
  );
}
