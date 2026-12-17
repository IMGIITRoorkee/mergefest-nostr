import { useState, type FormEvent } from "react";
import type { Relay } from "nostr-tools";
import { handleOf, join } from "../lib/join";
import { newSecretKey, parseSecretKey } from "../lib/keys";
import { extensionSigner, storedKeySigner, type Signer } from "../lib/signer";

type Props = {
  relay: Relay | null;
  /** Called with the key to use from now on. */
  onReady: (signer: Signer, secretKey?: Uint8Array) => void;
};

export function Join({ relay, onReady }: Props) {
  const [mode, setMode] = useState<"new" | "existing" | "extension">("new");
  const [handle, setHandle] = useState("");
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function finishJoin(cleanHandle: string, signer: Signer, secretKey?: Uint8Array) {
    await join(cleanHandle, signer);
    try {
      if (relay) {
        const profile = await signer.signEvent({
          kind: 0,
          created_at: Math.floor(Date.now() / 1000),
          tags: [],
          content: JSON.stringify({ name: cleanHandle }),
        });
        await relay.publish(profile).catch(() => {});
      }
    } catch {
      // Profile publishing is optional; joining already succeeded.
    }
    onReady(signer, secretKey);
  }

  async function joinWithNewKey(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const secretKey = newSecretKey();
      const cleanHandle = handle.trim().toLowerCase();
      await finishJoin(cleanHandle, storedKeySigner(secretKey), secretKey);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function joinWithExtension(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const signer = extensionSigner();
      const pubkey = await signer.getPublicKey();
      if (await handleOf(pubkey)) {
        onReady(signer);
        return;
      }
      if (!handle.trim()) {
        setError("Pick a handle to join.");
        return;
      }
      await finishJoin(handle.trim().toLowerCase(), signer);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function submitExistingKey(e: FormEvent) {
    e.preventDefault();
    try {
      const secretKey = parseSecretKey(pasted);
      onReady(storedKeySigner(secretKey), secretKey);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <section className="join">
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
          <button
            type="button"
            className="link"
            onClick={() => (setMode("extension"), setError(""))}
          >
            Use a browser extension
          </button>
        </form>
      ) : mode === "existing" ? (
        <form onSubmit={submitExistingKey}>
          <h2>Use your key</h2>
          <p className="muted">Paste your secret key. It never leaves this browser.</p>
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
          <button type="submit" disabled={!pasted.trim()}>
            Use this key
          </button>
          <button type="button" className="link" onClick={() => (setMode("new"), setError(""))}>
            Make a new key instead
          </button>
        </form>
      ) : (
        <form onSubmit={joinWithExtension}>
          <h2>Use a browser extension</h2>
          <p className="muted">Your extension keeps your key and asks you to approve signatures.</p>
          {typeof window !== "undefined" && !window.nostr && (
            <p className="error">
              No Nostr extension detected. Install one such as nos2x or Alby, then reload this page.
            </p>
          )}
          <label>
            Handle (only needed the first time)
            <input
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              placeholder="meera"
              autoComplete="off"
            />
          </label>
          {error && <p className="error">{error}</p>}
          <button type="submit" disabled={busy}>
            {busy ? "Working…" : "Continue with extension"}
          </button>
          <button type="button" className="link" onClick={() => (setMode("new"), setError(""))}>
            Back
          </button>
        </form>
      )}
    </section>
  );
}
