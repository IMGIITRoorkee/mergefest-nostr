import { useState, type ChangeEvent, type FormEvent } from "react";
import { finalizeEvent, type Relay } from "nostr-tools";
import { join } from "../lib/join";
import { decryptSecretKey, newSecretKey, parseSecretKey } from "../lib/keys";

type Props = {
  relay: Relay | null;
  /** Called with the key to use from now on. */
  onReady: (secretKey: Uint8Array) => void;
};

export function Join({ relay, onReady }: Props) {
  const [mode, setMode] = useState<"new" | "existing" | "restore">("new");
  const [handle, setHandle] = useState("");
  const [pasted, setPasted] = useState("");
  const [backupText, setBackupText] = useState("");
  const [backupPassword, setBackupPassword] = useState("");
  const [backupFileName, setBackupFileName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function switchMode(next: "new" | "existing" | "restore") {
    setMode(next);
    setError("");
    setBackupPassword("");
  }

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

  function submitExistingKey(e: FormEvent) {
    e.preventDefault();
    setError("");
    try {
      onReady(parseSecretKey(pasted));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleBackupFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError("");
    try {
      const text = (await file.text()).trim();
      if (!text) {
        setError("That file is empty.");
        return;
      }
      setBackupText(text);
      setBackupFileName(file.name);
    } catch {
      setError("Could not read that file. Try pasting the encrypted backup instead.");
    }
  }

  function submitBackup(e: FormEvent) {
    e.preventDefault();
    setError("");
    try {
      onReady(decryptSecretKey(backupText, backupPassword));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <section className="join">
      {mode === "new" ? (
        <form key="new" onSubmit={joinWithNewKey}>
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
          <button type="button" className="link" onClick={() => switchMode("existing")}>
            I have a key
          </button>
          <button type="button" className="link" onClick={() => switchMode("restore")}>
            Restore from backup
          </button>
        </form>
      ) : mode === "existing" ? (
        <form key="existing" onSubmit={submitExistingKey}>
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
          <button type="button" className="link" onClick={() => switchMode("new")}>
            Make a new key instead
          </button>
        </form>
      ) : (
        <form key="restore" onSubmit={submitBackup}>
          <h2>Restore from backup</h2>
          <p className="muted">
            Choose your encrypted backup file or paste the backup text, then enter its password.
          </p>
          <label>
            Backup file
            <input type="file" accept=".txt,.ncryptsec,text/plain" onChange={handleBackupFile} />
          </label>
          {backupFileName && <p className="muted">Loaded: {backupFileName}</p>}
          <label>
            Or paste encrypted backup
            <textarea
              rows={3}
              value={backupText}
              onChange={(e) => {
                setBackupText(e.target.value);
                setBackupFileName("");
                setError("");
              }}
              placeholder="ncryptsec1…"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label>
            Backup password
            <input
              type="password"
              value={backupPassword}
              onChange={(e) => {
                setBackupPassword(e.target.value);
                setError("");
              }}
              autoComplete="current-password"
              required
            />
          </label>
          {error && <p className="error">{error}</p>}
          <button type="submit" disabled={!backupText.trim() || !backupPassword}>
            Restore
          </button>
          <button type="button" className="link" onClick={() => switchMode("new")}>
            Make a new key instead
          </button>
        </form>
      )}
    </section>
  );
}
