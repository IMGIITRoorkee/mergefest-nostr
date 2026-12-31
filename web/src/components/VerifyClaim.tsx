import { useState, type FormEvent } from "react";
import type { Event, Relay } from "nostr-tools";
import { fetchHandles, fetchRoles, type Handles, type Roles } from "../lib/handles";
import { shortKey } from "../lib/keys";
import { verifyClaim, type VerificationResult } from "../lib/verify";
import { Post } from "./Post";

const LISTS_TIMEOUT_MS = 8_000;

type Lists = { handles: Handles; roles: Roles };

/** Who's who right now, so a key removed or banned since the page loaded isn't trusted. */
function freshLists(): Promise<Lists> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(reject, LISTS_TIMEOUT_MS);
  });
  return Promise.race([Promise.all([fetchHandles(), fetchRoles()]), timeout])
    .then(([handles, roles]) => ({ handles, roles }))
    .catch(() => {
      throw new Error("Couldn't load the list of members and their roles. Try again.");
    })
    .finally(() => clearTimeout(timer));
}

function postedOn(createdAt: number): string {
  return new Date(createdAt * 1000).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

type Props = {
  relay: Relay;
  handles: Handles;
  roles: Roles;
  connected: boolean;
};

/** Let students paste a forwarded message to see who signed it, if anyone did. */
export function VerifyClaim({ relay, connected, ...loaded }: Props) {
  // The lists fetched for the last check, which are newer than the ones the page loaded with.
  const [fresh, setFresh] = useState<Lists | null>(null);
  const { handles, roles } = fresh ?? loaded;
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
      const lists = await freshLists();
      const officials = [...lists.roles]
        .filter(([, role]) => role !== "student")
        .map(([key]) => key);
      const outcome = await verifyClaim(relay, text, officials, lists.handles);
      setFresh(lists);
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
          return (
            <div key={match.id} className="verify-match">
              <div className="verify-signer">
                Signed by {signerLabel(match.pubkey)} on {postedOn(match.created_at)}
              </div>
              <Post event={match} handle={handle} />
            </div>
          );
        })}
      </div>
    );
  }

  // A copy signed by a student or a club must not look like confirmation.
  const departmentExact =
    result?.exact.some((event) => roles.get(event.pubkey) === "department") ?? false;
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
          disabled={checking}
          onChange={(e) => {
            // A verdict belongs to the text it was checked for.
            setText(e.target.value);
            setResult(null);
            setError("");
          }}
          aria-label="Forwarded message to check"
        />
        <div className="verify-actions">
          {(text || result || error) && (
            <button type="button" className="link" onClick={onClear} disabled={checking}>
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
        <div
          className={`verify-result verify-result--${departmentExact ? "exact" : "near"}`}
          role="status"
        >
          <strong>
            {result.exact.length === 1
              ? `Exact text match — signed by ${signerLabel(result.exact[0].pubkey)} on ${postedOn(result.exact[0].created_at)}`
              : `Exact text matches (${result.exact.length}) — signed by ${result.exact.map((e) => `${signerLabel(e.pubkey)} on ${postedOn(e.created_at)}`).join(", ")}`}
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

      {result && result.deleted.length > 0 && (
        <div className="verify-result verify-result--none" role="status">
          <strong>Deleted by its author</strong>
          {result.deleted.map(({ event, at }) => (
            <p key={event.id}>
              {signerLabel(event.pubkey)} posted a matching message on {postedOn(event.created_at)}{" "}
              and deleted it on {postedOn(at)}. Don&apos;t treat it as current.
            </p>
          ))}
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
