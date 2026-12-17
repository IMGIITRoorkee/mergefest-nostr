import { useCallback, useEffect, useState } from "react";
import { cancelScheduled, getScheduled, type ScheduledPost } from "../lib/scheduled";

type QueueTab = "upcoming" | "history";
const activityTime = (item: ScheduledPost) =>
  item.status === "pending" || item.status === "publishing" ? item.publish_at : item.updated_at;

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
  const [tab, setTab] = useState<QueueTab>("upcoming");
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
    // Load from the authenticated API on mount and poll for status transitions.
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
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId("");
    }
  }

  const upcoming = items
    .filter((item) => item.status === "pending" || item.status === "publishing")
    .sort((a, b) => a.publish_at - b.publish_at);
  const history = items
    .filter((item) => ["published", "cancelled", "rejected"].includes(item.status))
    .sort((a, b) => activityTime(b) - activityTime(a));
  const visible = tab === "upcoming" ? upcoming : history;

  return (
    <section className="scheduled-posts" aria-label="Scheduled posts">
      <header className="scheduled-heading">
        <div>
          <p className="scheduled-eyebrow">Your queue</p>
          <h2>Scheduled posts</h2>
        </div>
      </header>
      <div className="scheduled-tabs" role="tablist" aria-label="Scheduled post views">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "upcoming"}
          onClick={() => setTab("upcoming")}
        >
          Upcoming <span>{upcoming.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "history"}
          onClick={() => setTab("history")}
        >
          History <span>{history.length}</span>
        </button>
      </div>
      {error && (
        <div className="scheduled-error" role="alert">
          <strong>Couldn’t load scheduled posts</strong>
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
      {!loading && !error && visible.length === 0 && (
        <div className="scheduled-empty">
          <span className="empty-mark" aria-hidden="true">
            ◷
          </span>
          <h3>{tab === "upcoming" ? "Nothing scheduled yet" : "No post history yet"}</h3>
          <p>
            {tab === "upcoming"
              ? "Posts you schedule will appear here, ready for their publication time."
              : "Published and cancelled posts will appear here."}
          </p>
        </div>
      )}
      {!error && visible.length > 0 && (
        <ul className="scheduled-list">
          {visible.map((item) => {
            const date = new Date(
              (tab === "upcoming" ? item.publish_at : activityTime(item)) * 1000,
            );
            const status = item.status === "rejected" ? "failed" : item.status;
            return (
              <li className="scheduled-card" key={item.id}>
                <div className="scheduled-card-main">
                  <div className="scheduled-card-top">
                    <span className={`schedule-status status-${status}`}>
                      {tab === "upcoming" ? "Scheduled" : status}
                    </span>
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
                  {item.status === "rejected" && (
                    <p className="scheduled-failure">This post could not be published.</p>
                  )}
                </div>
                {tab === "upcoming" && item.status === "pending" && (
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
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
