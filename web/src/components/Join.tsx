import { useEffect, useState, type FormEvent } from "react";
import { finalizeEvent, type Relay } from "nostr-tools";
import { join } from "../lib/join";
import { newSecretKey, parseSecretKey } from "../lib/keys";

type Props = {
  relay: Relay | null;
  /** Called with the key to use from now on. */
  onReady: (secretKey: Uint8Array) => void;
};

export function Join({ relay, onReady }: Props) {
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [handle, setHandle] = useState("");
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // null until the server has said whether joining needs a sign-in with the institute account,
  // and whether this browser already has one waiting.
  const [sign, setSign] = useState<{ required: boolean; signedIn: boolean } | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/auth/status")
      .then((response) => (response.ok ? response.json() : null))
      .then((status) => {
        if (active)
          setSign({
            required: Boolean(status?.sign_in_required),
            signedIn: Boolean(status?.signed_in),
          });
      })
      .catch(() => {
        if (active) setSign({ required: false, signedIn: false });
      });
    return () => {
      active = false;
    };
  }, []);

  async function joinWithNewKey(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const secretKey = newSecretKey();
      const cleanHandle = handle.trim().toLowerCase();
      await join(cleanHandle, secretKey);
      // Tell everyone our name with a profile event (kind 0).
      if (relay) {
        const profile = finalizeEvent(
          {
            kind: 0,
            created_at: Math.floor(Date.now() / 1000),
            tags: [],
            content: JSON.stringify({ name: cleanHandle }),
          },
          secretKey,
        );
        await relay.publish(profile).catch(() => {});
      }
      onReady(secretKey);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  // Signed in with the institute account: the key is joined (or linked, if it's already a
  // member), so the account is tied to it. Otherwise it's only used on this browser.
  const linking = Boolean(sign?.required && sign.signedIn);

  async function submitExistingKey(e: FormEvent) {
    e.preventDefault();
    setError("");
    let secretKey: Uint8Array;
    try {
      secretKey = parseSecretKey(pasted);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    if (!linking) {
      onReady(secretKey);
      return;
    }
    setBusy(true);
    try {
      await join(handle.trim().toLowerCase(), secretKey);
      onReady(secretKey);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="join">
      {sign?.required && !sign.signedIn && (
        <p>
          <a className="button" href="/api/auth/login">
            Sign in with your institute account
          </a>{" "}
          <span className="muted">First, then come back here to join.</span>
        </p>
      )}
      {sign?.required && sign.signedIn && (
        <p className="muted">
          You're signed in with your institute account. Pick a handle to join.
        </p>
      )}
      {mode === "new" ? (
        <form onSubmit={joinWithNewKey}>
          <h2>Join Chaupal</h2>
          <p className="muted">
            Pick a handle. A new key is made for you and kept in this browser.
          </p>
          <label>
            Handle
            <input
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              placeholder="meera"
              autoComplete="off"
              required
            />
          </label>
          {error && <p className="error">{error}</p>}
          <button type="submit" disabled={busy || !handle.trim()}>
            {busy ? "Joining…" : "Join"}
          </button>
          <button
            type="button"
            className="link"
            onClick={() => (setMode("existing"), setError(""))}
          >
            I have a key
          </button>
        </form>
      ) : (
        <form onSubmit={submitExistingKey}>
          <h2>Use your key</h2>
          <p className="muted">Paste your secret key. It never leaves this browser.</p>
          {linking && (
            <label>
              Handle
              <input
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                placeholder="meera"
                autoComplete="off"
                required
              />
              <span className="muted">
                If you joined before sign-in was required, use the handle you joined with.
              </span>
            </label>
          )}
          <label>
            Secret key
            <input
              type="password"
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder="nsec1…"
              autoComplete="off"
              required
            />
          </label>
          {error && <p className="error">{error}</p>}
          <button type="submit" disabled={busy || !pasted.trim() || (linking && !handle.trim())}>
            {busy ? "Linking…" : "Use this key"}
          </button>
          <button type="button" className="link" onClick={() => (setMode("new"), setError(""))}>
            Make a new key instead
          </button>
        </form>
      )}
    </section>
  );
}
