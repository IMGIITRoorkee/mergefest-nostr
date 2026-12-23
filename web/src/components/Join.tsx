import { useEffect, useMemo, useState, type ChangeEvent, type FormEvent } from "react";
import type { Relay } from "nostr-tools";
import { canHostEvents, fetchHandles, fetchRoles, type Handles, type Roles } from "../lib/handles";
import { handleOf, join } from "../lib/join";
import { decryptSecretKey, newSecretKey, parseSecretKey, publicKeyOf } from "../lib/keys";
import { extensionSigner, storedKeySigner, type Signer } from "../lib/signer";

type Props = {
  relay: Relay | null;
  /** Called with the key to use from now on. */
  onReady: (signer: Signer, secretKey?: Uint8Array) => void;
};

export function Join({ relay, onReady }: Props) {
  const [mode, setMode] = useState<"new" | "existing" | "restore" | "extension">("new");
  const [handle, setHandle] = useState("");
  const [pasted, setPasted] = useState("");
  const [backupText, setBackupText] = useState("");
  const [backupPassword, setBackupPassword] = useState("");
  const [backupFileName, setBackupFileName] = useState("");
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

  function switchMode(next: "new" | "existing" | "restore" | "extension") {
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

  // Signed in with the institute account: a student's key is joined (or linked, if it's
  // already a member), so the account is tied to it. Otherwise it's only used on this browser.
  const linking = Boolean(sign?.required && sign.signedIn);

  // Who is a member already and as what, to tell what a pasted key needs. If these can't be
  // fetched, the handle is asked for and the key is sent to the server, which ignores the
  // handle for a member and refuses a club's key.
  const [members, setMembers] = useState<Handles | null>(null);
  const [roles, setRoles] = useState<Roles | null>(null);
  useEffect(() => {
    if (!linking) return;
    let active = true;
    fetchHandles()
      .then((handles) => {
        if (active) setMembers(handles);
      })
      .catch(() => {});
    fetchRoles()
      .then((fresh) => {
        if (active) setRoles(fresh);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [linking]);

  const pastedPubkey = useMemo(() => {
    try {
      return publicKeyOf(parseSecretKey(pasted));
    } catch {
      return null;
    }
  }, [pasted]);

  // The handle the pasted key already has here. The server keeps it when it links the
  // account to the key, so there's no handle to pick.
  const memberHandle = (pastedPubkey && members?.get(pastedPubkey)) || null;
  // The key of a club, bhawan or department is shared and handed on, so a personal account
  // is never linked to it. It's only used on this browser, and the sign-in stays for the
  // person's own key.
  const sharedRole = pastedPubkey ? roles?.get(pastedPubkey) : undefined;
  const sharedKey = canHostEvents(sharedRole);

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
    const signer = storedKeySigner(secretKey);
    if (!linking || sharedKey) {
      onReady(signer, secretKey);
      return;
    }
    setBusy(true);
    try {
      await join(memberHandle ?? handle.trim().toLowerCase(), signer);
      onReady(signer, secretKey);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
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
      const secretKey = decryptSecretKey(backupText, backupPassword);
      onReady(storedKeySigner(secretKey), secretKey);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const needsHandle = linking && !sharedKey && !memberHandle;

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
            />
          </label>
          {error && <p className="error">{error}</p>}
          <button type="submit" disabled={busy || !handle.trim()}>
            {busy ? "Joining…" : "Join"}
          </button>
          <button type="button" className="link" onClick={() => switchMode("existing")}>
            I have a key
          </button>
          <button type="button" className="link" onClick={() => switchMode("extension")}>
            Use a browser extension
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
          {linking && sharedKey && (
            <p className="muted">
              This is the key of a {sharedRole}
              {memberHandle ? ` (${memberHandle})` : ""}. It will be used on this browser, and your
              institute account won't be linked to it. Your sign-in is kept for joining with your
              own key.
            </p>
          )}
          {linking && !sharedKey && memberHandle && (
            <p className="muted">
              This key has already joined as {memberHandle}. Your institute account will be linked
              to it.
            </p>
          )}
          {needsHandle && (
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
          )}
          {error && <p className="error">{error}</p>}
          <button
            type="submit"
            disabled={busy || !pasted.trim() || (needsHandle && !handle.trim())}
          >
            {busy ? "Linking…" : "Use this key"}
          </button>
          <button type="button" className="link" onClick={() => switchMode("new")}>
            Make a new key instead
          </button>
        </form>
      ) : mode === "restore" ? (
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
          <button type="button" className="link" onClick={() => switchMode("new")}>
            Back
          </button>
        </form>
      )}
    </section>
  );
}
