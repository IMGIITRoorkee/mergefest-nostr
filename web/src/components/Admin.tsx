import { useEffect, useState, type ReactNode } from "react";
import type { Handles } from "../lib/handles";
import { parseCalendarEvent } from "../lib/events";
import { shortKey } from "../lib/keys";
import { parseProfile } from "../lib/posts";
import { adminRequest, reasons, type Summary } from "../lib/reports";
import type { Signer } from "../lib/signer";
import { POLL_KIND } from "../lib/polls";
import { EventCard } from "./EventCard";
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

  async function update(item?: Summary, reason?: string) {
    setBusy(true);
    setError("");
    let failed = "";
    try {
      if (item) {
        const action = item.hidden ? "unhide" : "hide";
        // A profile or calendar event is hidden by its slot, which survives a new version.
        // A post is hidden by its id. Either can fail if it changed since the list loaded.
        const path = item.address
          ? `slots/${action}?address=${encodeURIComponent(item.address)}`
          : `posts/${item.post.id}/${action}`;
        const response = await adminRequest(signer, path, "POST", reason);
        if (!response.ok) {
          failed =
            "This changed since the list loaded. The list is refreshed, so you can try again.";
        }
      }
      const response = await adminRequest(signer, "reports");
      if (!response.ok) throw new Error("Couldn’t load reports.");
      setReports(await response.json());
      if (failed) setError(failed);
    } catch (err) {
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
        {reports.map((item) => {
          const actions = (
            <form
              className="report-actions"
              onSubmit={(event) => {
                event.preventDefault();
                const reason = new FormData(event.currentTarget).get("reason");
                void update(item, typeof reason === "string" ? reason.trim() : undefined);
              }}
            >
              <strong>
                {item.reporter_count} {item.reporter_count === 1 ? "reporter" : "reporters"}
              </strong>
              <span>
                {item.reasons
                  .map((reason) => reasons[reason as keyof typeof reasons] ?? reason)
                  .join(", ")}
              </span>
              <span className="muted">{item.hidden ? "Hidden" : "Visible"}</span>
              {!item.hidden && !item.address && (
                <label>
                  Reason for the author (optional)
                  <input name="reason" maxLength={280} disabled={busy} />
                </label>
              )}
              <button type="submit" disabled={busy}>
                {item.hidden ? "Unhide" : "Hide"}
              </button>
              <button type="button" disabled={busy} onClick={() => banAuthor(item.post.pubkey)}>
                Ban author
              </button>
            </form>
          );
          const handle = handles.get(item.post.pubkey);
          if (item.post.kind === 0) {
            // A profile: show what it says, not its raw JSON.
            const profile = parseProfile(item.post);
            return (
              <article key={item.post.id} className="post">
                <div className="post-body">
                  <header className="post-header">
                    <strong className="post-name">Profile</strong>
                    <span className="post-handle">
                      {handle ? `@${handle}` : shortKey(item.post.pubkey)}
                    </span>
                  </header>
                  <p className="post-content">Name: {profile?.name || "(none)"}</p>
                  {profile?.about && <p className="post-content">{profile.about}</p>}
                  {actions}
                </div>
              </article>
            );
          }
          const calendarEvent = parseCalendarEvent(item.post);
          if (calendarEvent) {
            return (
              <EventCard key={item.post.id} event={calendarEvent} handle={handle}>
                {actions}
              </EventCard>
            );
          }
          return (
            <Post
              key={item.post.id}
              event={item.post}
              handle={handle}
              pollContent={
                item.post.kind === POLL_KIND && (
                  <ul aria-label="Poll options">
                    {item.post.tags
                      .filter((tag) => tag[0] === "option")
                      .map((tag, index) => (
                        <li key={index}>{tag[2]}</li>
                      ))}
                  </ul>
                )
              }
            >
              {actions}
            </Post>
          );
        })}
      </div>
    </section>
  );
}
