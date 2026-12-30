import { useEffect, useId, useState, type FormEvent } from "react";
import { finalizeEvent, type Relay } from "nostr-tools";
import { nowMs, nowSeconds } from "../lib/clock";
import { type Poll, usePollResults, VOTE_KIND } from "../lib/polls";

type Props = {
  poll: Poll;
  relay: Relay;
  connected: boolean;
  secretKey?: Uint8Array | null;
  pubkey?: string;
};

export function PollCard({ poll, relay, connected, secretKey, pubkey }: Props) {
  const group = useId();
  const deadline = poll.end * 1000;
  const [closed, setClosed] = useState(() => Date.now() >= deadline);
  const { results, failed } = usePollResults(relay, poll.id, pubkey, closed);
  const [draft, setDraft] = useState<string[] | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const selected = draft ?? results?.selected ?? [];
  const canVote = !!secretKey && !closed;
  const unchanged =
    results &&
    results.selected.length === selected.length &&
    selected.every((id) => results.selected.includes(id));

  useEffect(() => {
    // Browsers clamp long timeouts. Recheck on waking a background tab too.
    let timer: number;
    function check() {
      window.clearTimeout(timer);
      const remaining = deadline - Date.now();
      if (remaining <= 0) setClosed(true);
      else timer = window.setTimeout(check, Math.min(remaining, 2147483647));
    }
    check();
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [deadline]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!secretKey || !connected || sending || !selected.length || unchanged || closed) return;
    const now = nowSeconds();
    if (now >= poll.end) {
      setClosed(true);
      return;
    }
    setSending(true);
    setError("");
    try {
      await relay.publish(
        finalizeEvent(
          {
            kind: VOTE_KIND,
            created_at: now,
            content: "",
            tags: [["e", poll.id], ...selected.map((id) => ["response", id])],
          },
          secretKey,
        ),
      );
      setDraft(null);
      // Two votes signed in the same second would be ordered by id, not click order.
      const wait = (now + 1) * 1000 - nowMs();
      if (wait > 0) await new Promise((resolve) => window.setTimeout(resolve, wait));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <form className="poll-card" onSubmit={submit}>
      <p className="muted">
        {closed
          ? "Closed · Final results"
          : "Closes " +
            new Date(deadline).toLocaleString("en-IN", {
              timeZone: "Asia/Kolkata",
              dateStyle: "medium",
              timeStyle: "short",
            }) +
            " IST"}
      </p>
      {canVote && (
        <p id={group + "-notice"}>
          Your vote is public on Nostr. Anyone can see your choices and public key.
        </p>
      )}
      <fieldset
        className="poll-fields"
        disabled={sending || !connected}
        aria-label={poll.question}
        aria-describedby={canVote ? group + "-notice" : undefined}
      >
        <legend>
          {canVote
            ? poll.multiple
              ? "Choose one or more"
              : "Choose one"
            : poll.multiple
              ? "Multiple choice"
              : "Single choice"}
        </legend>
        {poll.options.map(({ id, label }) => {
          const count = results?.counts[id] ?? 0;
          const percent = results?.voters ? Math.round((100 * count) / results.voters) : 0;
          const choice = (
            <>
              <span className="poll-fill" aria-hidden="true" style={{ width: percent + "%" }} />
              <span className="poll-label">
                {label}
                {results?.selected.includes(id) ? " · Your vote" : ""}
              </span>
              {results && (
                <span className="poll-count">
                  {count} ({percent}%)
                </span>
              )}
            </>
          );
          return canVote ? (
            <label key={id} className="poll-row poll-choice">
              <input
                type={poll.multiple ? "checkbox" : "radio"}
                name={group}
                checked={selected.includes(id)}
                onChange={(e) =>
                  setDraft(
                    !poll.multiple
                      ? [id]
                      : e.target.checked
                        ? [...selected, id]
                        : selected.filter((item) => item !== id),
                  )
                }
              />
              {choice}
            </label>
          ) : (
            <div key={id} className="poll-row poll-choice">
              {choice}
            </div>
          );
        })}
      </fieldset>
      <div className="poll-row">
        <span role="status">
          {results
            ? `${results.voters} ${results.voters === 1 ? "voter" : "voters"}`
            : failed
              ? ""
              : "Loading results…"}
        </span>
        {canVote && (
          <button type="submit" disabled={!connected || sending || !selected.length || unchanged}>
            {sending ? "Voting…" : results?.selected.length ? "Change vote" : "Vote"}
          </button>
        )}
      </div>
      {failed && (
        <p className="error" role="alert">
          Couldn’t refresh the results.
        </p>
      )}
      {error && !closed && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
