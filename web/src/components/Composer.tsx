import { useState, type FormEvent } from "react";
import { finalizeEvent, type Relay } from "nostr-tools";
import { hashtagTags } from "../lib/hashtags";

type Props = {
  relay: Relay;
  secretKey: Uint8Array;
  /** Whether the relay is connected. Without it you can write, but not post. */
  connected: boolean;
};

export function Composer({ relay, secretKey, connected }: Props) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    const content = text.trim();
    if (!content || !connected) return;

    setSending(true);
    setError("");
    try {
      const event = finalizeEvent(
        { kind: 1, created_at: Math.floor(Date.now() / 1000), tags: hashtagTags(content), content },
        secretKey,
      );
      // Waits for the relay's OK, and throws with its reason if the post was refused.
      await relay.publish(event);
      setText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <form className="composer" onSubmit={submit}>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="What's happening on campus?"
        aria-label="New post"
        rows={3}
      />
      {!connected && (
        <p className="composer-offline">
          You're offline. You can post again once you're reconnected.
        </p>
      )}
      <div className="composer-footer">
        {error && <p className="error">{error}</p>}
        <button type="submit" disabled={sending || !connected || !text.trim()}>
          {sending ? "Posting…" : "Post"}
        </button>
      </div>
    </form>
  );
}
