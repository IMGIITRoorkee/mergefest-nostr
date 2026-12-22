import { useState, type FormEvent } from "react";
import { finalizeEvent, type Relay } from "nostr-tools";
import { nowSeconds } from "../lib/clock";
import { istDateTimeToUnix } from "../lib/events";
import { hashtagTags } from "../lib/hashtags";
import { POLL_KIND } from "../lib/polls";

type Props = { relay: Relay; secretKey: Uint8Array; connected: boolean; hidden: boolean };

export function PollComposer({ relay, secretKey, connected, hidden }: Props) {
  const [options, setOptions] = useState(["", ""]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (sending || !connected) return;
    const form = e.currentTarget;
    const data = new FormData(form);
    const question = String(data.get("question")).trim();
    const labels = options.map((label) => label.trim());
    const [date, time] = String(data.get("closing")).split("T");
    const end = istDateTimeToUnix(date, time);
    const now = nowSeconds();
    if (!question || labels.some((label) => !label))
      return setError("Enter a question and fill in every option.");
    if (!Number.isFinite(end) || end <= now)
      return setError("Choose a closing time in the future.");
    setError("");
    setSending(true);
    try {
      const event = finalizeEvent(
        {
          kind: POLL_KIND,
          created_at: now,
          content: question,
          tags: [
            ...labels.map((label, i) => ["option", String(i + 1), label]),
            ["relay", relay.url],
            ["polltype", data.has("multiple") ? "multiplechoice" : "singlechoice"],
            ["endsAt", String(end)],
            ...hashtagTags(question),
          ],
        },
        secretKey,
      );
      await relay.publish(event);
      form.reset();
      setOptions(["", ""]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <form hidden={hidden} onSubmit={submit}>
      <fieldset className="poll-fields" disabled={sending}>
        <label>
          Question
          <input name="question" placeholder="What should we serve on Sunday?" required />
        </label>
        {options.map((label, i) => (
          <div className="poll-row" key={i}>
            <input
              aria-label={`Option ${i + 1}`}
              placeholder={`Option ${i + 1}`}
              value={label}
              required
              onChange={(e) =>
                setOptions(options.map((old, j) => (i === j ? e.target.value : old)))
              }
            />
            {options.length > 2 && (
              <button
                type="button"
                className="link"
                aria-label={`Remove option ${i + 1}`}
                onClick={() => setOptions(options.filter((_, j) => j !== i))}
              >
                Remove
              </button>
            )}
          </div>
        ))}
        <button
          type="button"
          className="link"
          disabled={options.length >= 10}
          onClick={() => setOptions([...options, ""])}
        >
          + Add option
        </button>
        <label className="poll-row">
          <input type="checkbox" name="multiple" />
          Allow multiple choices
        </label>
        <label>
          Closes at (IST)
          <input type="datetime-local" name="closing" required />
        </label>
      </fieldset>
      {!hidden && !connected && (
        <p className="composer-offline">You're offline. Reconnect to publish your poll.</p>
      )}
      <div className="composer-footer">
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <button type="submit" disabled={sending || !connected}>
          {sending ? "Publishing…" : "Publish poll"}
        </button>
      </div>
    </form>
  );
}
