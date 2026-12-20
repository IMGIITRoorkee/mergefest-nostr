import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  encodePublicKey,
  encodeSecretKey,
  encryptSecretKey,
  MIN_BACKUP_PASSWORD_LENGTH,
} from "../lib/keys";

type Props = {
  secretKey: Uint8Array;
  pubkey: string;
  onClose: () => void;
};

function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function YourKey({ secretKey, pubkey, onClose }: Props) {
  const npub = encodePublicKey(pubkey);

  const [copyStatus, setCopyStatus] = useState<"" | "npub" | "nsec" | "failed">("");
  const copyTimerRef = useRef<number | null>(null);

  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [backupError, setBackupError] = useState("");
  const [backupMessage, setBackupMessage] = useState("");

  const [showWarning, setShowWarning] = useState(false);
  const [revealedNsec, setRevealedNsec] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  async function copyText(text: string, kind: "npub" | "nsec") {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus(kind);
    } catch {
      setCopyStatus("failed");
    }
    copyTimerRef.current = window.setTimeout(() => setCopyStatus(""), 2500);
  }

  function handleDownloadBackup(e: FormEvent) {
    e.preventDefault();
    setBackupError("");
    setBackupMessage("");

    if (!password) {
      setBackupError("Enter a password to protect your backup.");
      return;
    }
    if (password.trim().length < MIN_BACKUP_PASSWORD_LENGTH) {
      setBackupError(
        `Use at least ${MIN_BACKUP_PASSWORD_LENGTH} characters (a few words as a passphrase works well).`,
      );
      return;
    }
    if (password !== confirmPassword) {
      setBackupError("Those passwords don't match.");
      return;
    }

    try {
      const encrypted = encryptSecretKey(secretKey, password);
      const filename = `chaupal-backup-${npub.slice(0, 12)}.txt`;
      downloadTextFile(filename, `${encrypted}\n`);
      setPassword("");
      setConfirmPassword("");
      setBackupMessage(
        "Encrypted backup downloaded. Keep the file and password separate — without the password, it can't be restored.",
      );
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : String(err));
    }
  }

  function revealSecretKey() {
    setRevealedNsec(encodeSecretKey(secretKey));
    setShowWarning(false);
  }

  function hideSecretKey() {
    setRevealedNsec(null);
    setShowWarning(false);
    setCopyStatus((status) => (status === "nsec" ? "" : status));
  }

  return (
    <section className="your-key" aria-labelledby="your-key-heading">
      <div className="key-header">
        <h2 id="your-key-heading">Your key</h2>
        <button type="button" className="link" onClick={onClose}>
          Back to feed
        </button>
      </div>

      <div className="key-section">
        <h3>Public key</h3>
        <p className="muted">Share this so others can find your account.</p>
        <div className="key-row">
          <code className="key-value">{npub}</code>
          <button type="button" onClick={() => copyText(npub, "npub")}>
            {copyStatus === "npub" ? "Copied" : "Copy"}
          </button>
        </div>
        {copyStatus === "failed" && (
          <p className="error">Couldn&apos;t copy automatically. Select the text and copy it.</p>
        )}
      </div>

      <div className="key-section">
        <h3>Download encrypted backup</h3>
        <p className="muted">
          Protects your key with a password in a file that is safe to save in your notes or email.
        </p>
        <form onSubmit={handleDownloadBackup}>
          <label>
            Password
            <input
              type="password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setBackupError("");
                setBackupMessage("");
              }}
              autoComplete="new-password"
              aria-describedby="backup-password-hint"
              required
            />
          </label>
          <p id="backup-password-hint" className="muted">
            Use at least {MIN_BACKUP_PASSWORD_LENGTH} characters, like a few words together — short
            passwords can be guessed if someone finds the file.
          </p>
          <label>
            Confirm password
            <input
              type="password"
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                setBackupError("");
                setBackupMessage("");
              }}
              autoComplete="new-password"
              required
            />
          </label>
          {backupError && <p className="error">{backupError}</p>}
          {backupMessage && <p className="key-success">{backupMessage}</p>}
          <button type="submit">Download encrypted backup</button>
        </form>
      </div>

      <div className="key-section">
        <h3>Raw secret key</h3>
        <p className="muted">Only needed if you want to move this account to another Nostr app.</p>

        {revealedNsec ? (
          <>
            <div className="key-warning" role="alert">
              Anyone who sees this key can post as you forever. Do not screenshot or share it.
            </div>
            <div className="key-row">
              <code className="key-value">{revealedNsec}</code>
              <button type="button" onClick={() => copyText(revealedNsec, "nsec")}>
                {copyStatus === "nsec" ? "Copied" : "Copy"}
              </button>
            </div>
            <button type="button" className="secondary-btn" onClick={hideSecretKey}>
              Hide secret key
            </button>
          </>
        ) : showWarning ? (
          <div className="key-warning" role="alert">
            <p>
              <strong>Careful:</strong> anyone with your raw secret key can post as you forever.
              Never screenshot or send it to anyone. Use the encrypted backup above unless another
              app asks for your raw key.
            </p>
            <div className="key-actions">
              <button type="button" onClick={revealSecretKey}>
                I understand, show my secret key
              </button>
              <button type="button" className="link" onClick={() => setShowWarning(false)}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className="secondary-btn" onClick={() => setShowWarning(true)}>
            Show raw secret key
          </button>
        )}
      </div>
    </section>
  );
}
