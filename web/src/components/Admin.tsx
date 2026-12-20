import { useEffect, useState, type ReactNode } from "react";
import type { Handles } from "../lib/handles";
import { adminRequest, reasons, type Summary } from "../lib/reports";
import type { Signer } from "../lib/signer";
import { Post } from "./Post";

type Props = { signer: Signer; handles: Handles; children: ReactNode };

export function Admin({ signer, handles, children }: Props) {
  const [allowed, setAllowed] = useState(false);
  const [open, setOpen] = useState(false);
  const [reports, setReports] = useState<Summary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function banAuthor(pubkey: string) {
    const sure = window.confirm(
      "Ban this person? Their key can't join or post again. Their old posts stay until they're hidden.",
    );
    if (!sure) return;
    setBusy(true);
    setError("");
    try {
      const response = await adminRequest(signer, "bans/" + pubkey, "POST");
      if (!response.ok) throw new Error("Couldn’t ban this person.");
      const queue = await adminRequest(signer, "reports");
      if (!queue.ok) throw new Error("Couldn’t load reports.");
      setReports(await queue.json());
    } catch (err) {
      setReports([]);
      setError(err instanceof Error ? err.message : "Check your connection and refresh.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (signer.kind === "extension") return;
    let active = true;
    adminRequest(signer, "reports")
      .then((response) => {
        if (active) setAllowed(response.ok);
      })
      .catch(() => {
        /* Feed stays available if the moderation API is offline. */
      });
    return () => {
      active = false;
    };
  }, [signer]);

  async function openExtensionAdminTools() {
    setBusy(true);
    setError("");
    try {
      const response = await adminRequest(signer, "reports");
      if (!response.ok) throw new Error("You don't have admin access.");
      setReports(await response.json());
      setOpen(true);
      setAllowed(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  async function update(item?: Summary) {
    setBusy(true);
    setError("");
    try {
      if (item) {
        const action = item.hidden ? "unhide" : "hide";
        const response = await adminRequest(signer, "posts/" + item.post.id + "/" + action, "POST");
        if (!response.ok) throw new Error("Couldn’t " + action + " this post.");
      }
      const response = await adminRequest(signer, "reports");
      if (!response.ok) throw new Error("Couldn’t load reports.");
      setReports(await response.json());
    } catch (err) {
      setReports([]);
      setError(err instanceof Error ? err.message : "Check your connection and refresh.");
    } finally {
      setBusy(false);
    }
  }

  // Keep the feed and composer mounted while the stored-key admin check finishes.
  if (!open)
    return (
      <>
        {allowed && (
          <button
            className="link"
            onClick={() => {
              setOpen(true);
              void update();
            }}
          >
            Review reports
          </button>
        )}
        {signer.kind === "extension" && (
          <button className="link" disabled={busy} onClick={openExtensionAdminTools}>
            Admin tools
          </button>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {children}
      </>
    );
  return (
    <section aria-label="Moderation">
      <div className="tag-header">
        <h2>Reported posts</h2>
        <button className="link" disabled={busy} onClick={() => update()}>
          Refresh
        </button>
        <button className="link" onClick={() => setOpen(false)}>
          Back to feed
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {busy && <p role="status">Updating…</p>}
      {!error && !busy && !reports.length && <p className="muted">No reported posts.</p>}
      <div className="feed">
        {reports.map((item) => (
          <Post key={item.post.id} event={item.post} handle={handles.get(item.post.pubkey)}>
            <div className="report-actions">
              <strong>
                {item.reporter_count} {item.reporter_count === 1 ? "reporter" : "reporters"}
              </strong>
              <span>
                {item.reasons
                  .map((reason) => reasons[reason as keyof typeof reasons] ?? reason)
                  .join(", ")}
              </span>
              <span className="muted">{item.hidden ? "Hidden" : "Visible"}</span>
              <button disabled={busy} onClick={() => update(item)}>
                {item.hidden ? "Unhide" : "Hide"}
              </button>
              <button disabled={busy} onClick={() => banAuthor(item.post.pubkey)}>
                Ban author
              </button>
            </div>
          </Post>
        ))}
      </div>
    </section>
  );
}
