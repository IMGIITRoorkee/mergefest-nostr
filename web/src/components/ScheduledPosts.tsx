import { useCallback, useEffect, useState } from "react";
import { cancelScheduled, getScheduled, type ScheduledPost } from "../lib/scheduled";

/** The author's posts that are waiting to go out. Once one goes out it is in the feed. */
export function ScheduledPosts({
  secretKey,
  onEdit,
  refreshVersion,
}: {
  secretKey: Uint8Array;
  onEdit: (item: ScheduledPost) => void;
  refreshVersion: number;
}) {
  const [items, setItems] = useState<ScheduledPost[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const reload = useCallback(async () => {
    try {
      const result = await getScheduled(secretKey);
      setItems(Array.isArray(result.scheduled) ? result.scheduled : []);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [secretKey]);
  useEffect(() => {
    // Load from the authenticated API on mount, and poll so posts that went out drop off.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
    const timer = window.setInterval(() => void reload(), 15_000);
    return () => window.clearInterval(timer);
  }, [reload, refreshVersion]);

  async function cancel(item: ScheduledPost) {
    setBusyId(item.id);
    try {
      await cancelScheduled(item.id, secretKey);
      await reload();
    } catch (err) {
      // It may have gone out just before the cancel arrived: show what is still waiting,
      // then say why the cancel failed.
      await reload();
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId("");
    }
  }

  const waiting = [...items].sort((a, b) => a.event.created_at - b.event.created_at);

  return (
    <section className="scheduled-posts" aria-label="Scheduled posts">
      <header className="scheduled-heading">
        <div>
          <p className="scheduled-eyebrow">Your queue</p>
          <h2>
            Scheduled posts <span>{waiting.length}</span>
          </h2>
        </div>
      </header>
      {error && (
        <div className="scheduled-error" role="alert">
          <strong>Something went wrong with your scheduled posts</strong>
          <span>{error}</span>
          <button
            type="button"
            className="scheduled-retry"
            onClick={() => {
              setLoading(true);
              void reload();
            }}
          >
            Try again
          </button>
        </div>
      )}
      {loading && !error && (
        <p className="scheduled-message" role="status">
          Loading your scheduled posts…
        </p>
      )}
      {!loading && waiting.length === 0 && (
        <div className="scheduled-empty">
          <span className="empty-mark" aria-hidden="true">
            ◷
          </span>
          <h3>Nothing scheduled yet</h3>
          <p>Posts you schedule wait here, visible only to you, until their time.</p>
        </div>
      )}
      {waiting.length > 0 && (
        <ul className="scheduled-list">
          {waiting.map((item) => {
            const date = new Date(item.event.created_at * 1000);
            return (
              <li className="scheduled-card" key={item.id}>
                <div className="scheduled-card-main">
                  <div className="scheduled-card-top">
                    <span className="schedule-status">Scheduled</span>
                    <time dateTime={date.toISOString()}>
                      <span>
                        {date.toLocaleDateString(undefined, {
                          weekday: "short",
                          month: "short",
                          day: "numeric",
                          year: "numeric",
                        })}
                      </span>
                      <span>
                        {date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}{" "}
                        · {Intl.DateTimeFormat().resolvedOptions().timeZone}
                      </span>
                    </time>
                  </div>
                  <p className="scheduled-content">{item.event.content}</p>
                </div>
                <div className="scheduled-actions">
                  <button type="button" className="scheduled-edit" onClick={() => onEdit(item)}>
                    Edit
                  </button>
                  <button
                    type="button"
                    className="scheduled-cancel"
                    disabled={busyId === item.id}
                    onClick={() => void cancel(item)}
                  >
                    {busyId === item.id ? "Cancelling…" : "Cancel"}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
