import { useState, type FormEvent } from "react";
import type { Event, Relay } from "nostr-tools";
import type { Handles, Roles } from "../lib/handles";
import { shortKey } from "../lib/keys";
import { verifyClaim, type VerificationResult } from "../lib/verify";
import { Post } from "./Post";

type Props = {
  relay: Relay;
  handles: Handles;
  roles: Roles;
  connected: boolean;
};

/** Let students paste a forwarded message to see who signed it, if anyone did. */
export function VerifyClaim({ relay, handles, roles, connected }: Props) {
  const [text, setText] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<VerificationResult | null>(null);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!text.trim()) return;
    if (!connected) {
      setError("Relay is offline — couldn't check this message.");
      setResult(null);
      return;
    }

    setChecking(true);
    setError("");
    try {
      const outcome = await verifyClaim(relay, text);
      setResult(outcome);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't check this message.");
      setResult(null);
    } finally {
      setChecking(false);
    }
  }

  function onClear() {
    setText("");
    setResult(null);
    setError("");
  }

  function signerLabel(pubkey: string): string {
    const handle = handles.get(pubkey);
    const role = roles.get(pubkey);
    if (handle && role) return `@${handle} (${role})`;
    if (handle) return `@${handle}`;
    return shortKey(pubkey);
  }

  function renderMatches(events: Event[]) {
    return (
      <div className="verify-matches">
        {events.map((match) => {
          const handle = handles.get(match.pubkey);
          const role = roles.get(match.pubkey);
          return (
            <div key={match.id} className="verify-match">
              <div className="verify-signer">
                <span>
                  Signed by <strong>{handle ? `@${handle}` : shortKey(match.pubkey)}</strong>
                </span>
                {role && <span className={`role-badge role-badge--${role}`}>{role}</span>}
              </div>
              <Post event={match} handle={handle} />
            </div>
          );
        })}
      </div>
    );
  }

  const hasNonDepartmentExact =
    result?.exact.some((event) => roles.get(event.pubkey) !== "department") ?? false;

  return (
    <section className="verify-card" aria-label="Is this real?">
      <h2>Is this real?</h2>
      <p className="muted">Paste a forwarded message to see who signed it, if anyone did.</p>

      <form onSubmit={onSubmit}>
        <textarea
          rows={3}
          placeholder="e.g. Fwd: Mid-sem postponed to Monday. Official."
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="Forwarded message to check"
        />
        <div className="verify-actions">
          {(text || result || error) && (
            <button type="button" className="link" onClick={onClear}>
              Clear
            </button>
          )}
          <button type="submit" disabled={checking || !text.trim() || !connected}>
            {checking ? "Checking…" : "Check"}
          </button>
        </div>
      </form>

      {!connected && (
        <p className="muted" role="status">
          Offline — couldn&apos;t check right now. Waiting for the relay to reconnect…
        </p>
      )}

      {error && (
        <div className="verify-result verify-result--error" role="alert">
          <strong>Couldn&apos;t check right now</strong>
          <p>{error}</p>
        </div>
      )}

      {result && result.status === "empty" && (
        <div className="verify-result verify-result--near" role="status">
          <strong>Enter words from the message to check</strong>
          <p>Punctuation or common filler words alone aren&apos;t enough to search.</p>
        </div>
      )}

      {result && result.status === "exact" && (
        <div className="verify-result verify-result--exact" role="status">
          <strong>
            {result.exact.length === 1
              ? `Exact text match — signed by ${signerLabel(result.exact[0].pubkey)}`
              : `Exact text matches (${result.exact.length}) — signed by ${result.exact.map((e) => signerLabel(e.pubkey)).join(", ")}`}
          </strong>
          {hasNonDepartmentExact && (
            <p>
              Check the signer&apos;s role carefully — posts from students, clubs, or bhawans are
              not department notices.
            </p>
          )}
          {renderMatches(result.exact)}

          {result.near.length > 0 && (
            <div className="verify-related">
              <strong>Related signed posts on Chaupal</strong>
              <p>Compare with these similar signed posts too:</p>
              {renderMatches(result.near)}
            </div>
          )}
        </div>
      )}

      {result && result.status === "near" && (
        <div className="verify-result verify-result--near" role="status">
          <strong>No exact match — similar signed posts found</strong>
          <p>
            The pasted text does not match any signed post word-for-word. Compare carefully with{" "}
            {result.near.length === 1 ? "this signed post" : "these signed posts"}:
          </p>
          {renderMatches(result.near)}
        </div>
      )}

      {result && result.status === "none" && (
        <div className="verify-result verify-result--none" role="status">
          <strong>No signed post found</strong>
          <p>No signed post on Chaupal matches this text. Treat it as unverified.</p>
        </div>
      )}
    </section>
  );
}
