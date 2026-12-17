import { useState, type FormEvent } from "react";
import { finalizeEvent, type Event, type Relay } from "nostr-tools";
import { hashtagTags } from "../lib/hashtags";
import { schedulePost, type ScheduledPost } from "../lib/scheduled";

type Props = {
  relay: Relay;
  secretKey: Uint8Array;
  /** Whether the relay is connected. Without it you can write, but not post. */
  connected: boolean;
  editing?: ScheduledPost | null;
  onEdited?: () => void;
};

export function Composer({ relay, secretKey, connected, editing, onEdited }: Props) {
  const localDateTime = (date: Date) => {
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
    return local.toISOString().slice(0, 16);
  };
  const [text, setText] = useState(() => editing?.event.content ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [scheduleAttempt, setScheduleAttempt] = useState<Event | null>(null);
  const [scheduledAt, setScheduledAt] = useState(() =>
    editing ? localDateTime(new Date(editing.publish_at * 1000)) : "",
  );
  const [scheduleError, setScheduleError] = useState("");
  const [scheduleEnabled, setScheduleEnabled] = useState(Boolean(editing));
  const defaultScheduledTime = () => {
    const now = new Date();
    now.setMinutes(Math.ceil((now.getMinutes() + 1) / 5) * 5, 0, 0);
    return localDateTime(now);
  };
  const minimumDateTime = localDateTime(new Date());
  const datePart = scheduledAt.slice(0, 10) || defaultScheduledTime().slice(0, 10);
  const timePart = scheduledAt.slice(11, 16) || defaultScheduledTime().slice(11, 16);
  const [hour24, minute] = timePart.split(":").map(Number);
  const selectedHour = hour24 % 12 || 12;
  const period = hour24 >= 12 ? "PM" : "AM";
  function setTime(hour: number, minutes: number, meridiem: "AM" | "PM") {
    const hour24Value = (hour % 12) + (meridiem === "PM" ? 12 : 0);
    setScheduledAt(
      `${datePart}T${String(hour24Value).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`,
    );
    setScheduleError("");
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    const content = text.trim();
    if (!content || !connected) return;

    setSending(true);
    setError("");
    try {
      const event =
        scheduleAttempt ??
        finalizeEvent(
          {
            kind: 1,
            created_at: Math.floor(Date.now() / 1000),
            tags: hashtagTags(content),
            content,
          },
          secretKey,
        );
      if (scheduledAt) {
        const publishAt = Math.floor(new Date(scheduledAt).getTime() / 1000);
        if (!Number.isFinite(publishAt) || publishAt <= Math.floor(Date.now() / 1000)) {
          setScheduleError("Choose a date and time in the future.");
          throw new Error("Choose a date and time in the future.");
        }
        setScheduleError("");
        setScheduleAttempt(event);
        await schedulePost(event, publishAt, secretKey, editing?.id);
        setScheduleAttempt(null);
        setText("");
        setScheduledAt("");
        setScheduleEnabled(false);
        onEdited?.();
        return;
      }
      // Waits for the relay's OK, and throws with its reason if the post was refused.
      await relay.publish(event);
      setScheduleAttempt(null);
      setText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <form className="composer" onSubmit={submit}>
      <textarea
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setScheduleAttempt(null);
        }}
        placeholder="What's happening on campus?"
        aria-label="New post"
        rows={3}
      />
      <section className="schedule-picker" aria-label="Schedule publication">
        <div className="schedule-picker-heading">
          <span aria-hidden="true">◷</span>
          <div>
            <strong>{editing ? "Edit scheduled publication" : "Schedule publication"}</strong>
            <small>Choose when your post should go live</small>
          </div>
          <label className="schedule-toggle">
            <input
              type="checkbox"
              checked={scheduleEnabled}
              aria-label="Schedule this post"
              onChange={(e) => {
                setScheduleEnabled(e.target.checked);
                if (e.target.checked && !scheduledAt) setScheduledAt(defaultScheduledTime());
                if (!e.target.checked) setScheduledAt("");
                setScheduleError("");
              }}
            />
          </label>
        </div>
        {scheduleEnabled && (
          <>
            <div className="schedule-fields">
              <label>
                Date
                <input
                  aria-label="Publication date"
                  type="date"
                  min={minimumDateTime.slice(0, 10)}
                  value={scheduledAt.slice(0, 10)}
                  onChange={(e) => {
                    setScheduledAt(`${e.target.value}T${timePart}`);
                    setScheduleError("");
                  }}
                  required
                />
              </label>
              <fieldset className="schedule-time-field">
                <legend>Time</legend>
                <div className="schedule-time-controls">
                  <label className="schedule-time-choice">
                    <select
                      aria-label="Publication hour"
                      value={selectedHour}
                      onChange={(e) => setTime(Number(e.target.value), minute, period)}
                    >
                      {Array.from({ length: 12 }, (_, i) => i + 1).map((h) => (
                        <option key={h} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                    <span>Hour</span>
                  </label>
                  <span className="schedule-time-colon" aria-hidden="true">
                    :
                  </span>
                  <label className="schedule-time-choice">
                    <input
                      aria-label="Publication minute"
                      type="number"
                      inputMode="numeric"
                      min="0"
                      max="59"
                      step="1"
                      value={String(minute).padStart(2, "0")}
                      onChange={(e) => {
                        const nextMinute = Number(e.target.value);
                        if (e.target.value !== "" && nextMinute >= 0 && nextMinute <= 59) {
                          setTime(selectedHour, nextMinute, period);
                        }
                      }}
                      onBlur={(e) => {
                        const nextMinute = Number(e.target.value);
                        if (e.target.value === "" || nextMinute < 0 || nextMinute > 59) {
                          e.target.value = String(minute).padStart(2, "0");
                        }
                      }}
                    />
                    <span>Minute</span>
                  </label>
                  <div className="schedule-period" role="group" aria-label="AM or PM">
                    <button
                      type="button"
                      aria-pressed={period === "AM"}
                      onClick={() => setTime(selectedHour, minute, "AM")}
                    >
                      AM
                    </button>
                    <button
                      type="button"
                      aria-pressed={period === "PM"}
                      onClick={() => setTime(selectedHour, minute, "PM")}
                    >
                      PM
                    </button>
                  </div>
                </div>
              </fieldset>
            </div>
            <p className="schedule-zone">
              Times shown in your local timezone ·{" "}
              {Intl.DateTimeFormat().resolvedOptions().timeZone}
            </p>
            {scheduledAt && (
              <p className="schedule-preview">
                Publishes{" "}
                <strong>
                  {new Date(scheduledAt).toLocaleString(undefined, {
                    weekday: "short",
                    month: "short",
                    day: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </strong>
              </p>
            )}
            {scheduleError && (
              <p className="error" role="alert">
                {scheduleError}
              </p>
            )}
            <button
              className="schedule-clear"
              type="button"
              onClick={() => {
                setScheduledAt("");
                setScheduleEnabled(false);
                setScheduleError("");
              }}
            >
              Clear schedule
            </button>
          </>
        )}
      </section>
      {!connected && (
        <p className="composer-offline">
          You're offline. You can post again once you're reconnected.
        </p>
      )}
      <div className="composer-footer">
        {error && <p className="error">{error}</p>}
        <button type="submit" disabled={sending || !connected || !text.trim()}>
          {sending
            ? "Sending…"
            : editing
              ? "Save new signed version"
              : scheduleEnabled
                ? "Schedule post"
                : "Post"}
        </button>
      </div>
    </form>
  );
}
