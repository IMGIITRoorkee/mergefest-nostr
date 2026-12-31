import { useState } from "react";
import type { Event, Relay } from "nostr-tools";
import { signDeletion } from "../lib/deletions";

type Props = { post: Event; relay: Relay; secretKey: Uint8Array };

/** A Delete button for your own post. The post disappears when the relay sends the deletion back. */
export function Delete({ post, relay, secretKey }: Props) {
  const [state, setState] = useState<"idle" | "deleting" | "failed">("idle");

  async function remove() {
    if (!window.confirm("Delete this post?")) return;
    setState("deleting");
    try {
      await relay.publish(signDeletion(post, secretKey));
      // Nothing more to do: the feed removes the post when the deletion arrives.
    } catch {
      setState("failed");
    }
  }

  return (
    <>
      <button className="link delete" disabled={state === "deleting"} onClick={remove}>
        {state === "deleting" ? "Deleting…" : "Delete"}
      </button>
      {state === "failed" && (
        <span role="alert" className="error">
          Couldn’t delete the post. Try again.
        </span>
      )}
    </>
  );
}
