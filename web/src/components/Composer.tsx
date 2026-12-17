import { useState, type FormEvent } from "react";
import { finalizeEvent, type Event, type Relay } from "nostr-tools";
import {
  addDaysToIsoDate,
  istDateTimeToUnix,
  slugifyDTag,
  unixToIstInputs,
  type CalendarEvent,
  type CalendarKind,
} from "../lib/events";
import { hashtagTags } from "../lib/hashtags";
import { replyTags } from "../lib/threads";
import { schedulePost, type ScheduledPost } from "../lib/scheduled";

type Props = {
  relay: Relay;
  secretKey: Uint8Array;
  /** Whether the relay is connected. Without it you can write, but not post. */
  connected: boolean;
  reply?: { parent: Event; close: () => void };
  canCreateEvents?: boolean;
  editingEvent?: CalendarEvent | null;
  onCancelEdit?: () => void;
  editingScheduled?: ScheduledPost | null;
  onScheduleSaved?: () => void;
};

const MANAGED_EVENT_TAGS = new Set([
  "d",
  "title",
  "name",
  "start",
  "start_tzid",
  "end",
  "location",
  "t",
]);

function initialEventFields(editingEvent: CalendarEvent | null) {
  if (!editingEvent) {
    return {
      mode: "post" as const,
      eventKind: 31923 as CalendarKind,
      title: "",
      startDate: "",
      endDate: "",
      startTime: "18:00",
      endTime: "",
      location: "",
      description: "",
    };
  }
  if (editingEvent.kind === 31922) {
    const inclusiveEnd = editingEvent.end ? addDaysToIsoDate(editingEvent.end, -1) : "";
    return {
      mode: "event" as const,
      eventKind: 31922 as CalendarKind,
      title: editingEvent.title,
      startDate: editingEvent.start,
      endDate: inclusiveEnd > editingEvent.start ? inclusiveEnd : "",
      startTime: "18:00",
      endTime: "",
      location: editingEvent.location ?? "",
      description: editingEvent.description,
    };
  }
  const startIst = unixToIstInputs(Number(editingEvent.start));
  const endIst = editingEvent.end ? unixToIstInputs(Number(editingEvent.end)) : null;
  return {
    mode: "event" as const,
    eventKind: 31923 as CalendarKind,
    title: editingEvent.title,
    startDate: startIst.date,
    endDate: endIst && endIst.date !== startIst.date ? endIst.date : "",
    startTime: startIst.time,
    endTime: endIst ? endIst.time : "",
    location: editingEvent.location ?? "",
    description: editingEvent.description,
  };
}

export function Composer({
  relay,
  secretKey,
  connected,
  reply,
  canCreateEvents = false,
  editingEvent = null,
  onCancelEdit,
  editingScheduled = null,
  onScheduleSaved,
}: Props) {
  const initial = initialEventFields(editingEvent);
  const [mode, setMode] = useState<"post" | "event">(initial.mode);
  const [text, setText] = useState(() => editingScheduled?.event.content ?? "");

  // Event fields (NIP-52)
  const [eventKind, setEventKind] = useState<CalendarKind>(initial.eventKind);
  const [title, setTitle] = useState(initial.title);
  const [startDate, setStartDate] = useState(initial.startDate);
  const [endDate, setEndDate] = useState(initial.endDate);
  const [startTime, setStartTime] = useState(initial.startTime);
  const [endTime, setEndTime] = useState(initial.endTime);
  const [location, setLocation] = useState(initial.location);
  const [description, setDescription] = useState(initial.description);

  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const localDateTime = (date: Date) => {
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
    return local.toISOString().slice(0, 16);
  };
  const defaultScheduledTime = () => {
    const now = new Date();
    now.setMinutes(Math.ceil((now.getMinutes() + 1) / 5) * 5, 0, 0);
    return localDateTime(now);
  };
  const [scheduledAt, setScheduledAt] = useState(() =>
    editingScheduled ? localDateTime(new Date(editingScheduled.publish_at * 1000)) : "",
  );
  const [scheduleEnabled, setScheduleEnabled] = useState(Boolean(editingScheduled));
  const [scheduleError, setScheduleError] = useState("");
  const [scheduleAttempt, setScheduleAttempt] = useState<Event | null>(null);

  function resetEventForm() {
    setTitle("");
    setStartDate("");
    setEndDate("");
    setStartTime("18:00");
    setEndTime("");
    setLocation("");
    setDescription("");
  }

  async function submitPost(e: FormEvent) {
    e.preventDefault();
    const content = text.trim();
    if (sending || !content || !connected) return;

    setSending(true);
    setError("");
    try {
      const event = finalizeEvent(
        {
          kind: 1,
          created_at: Math.floor(Date.now() / 1000),
          tags: [...(reply ? replyTags(reply.parent) : []), ...hashtagTags(content)],
          content,
        },
        secretKey,
      );
      if (scheduleEnabled && !reply) {
        const publishAt = Math.floor(new Date(scheduledAt).getTime() / 1000);
        if (!Number.isFinite(publishAt) || publishAt <= Math.floor(Date.now() / 1000)) {
          setScheduleError("Choose a date and time in the future.");
          setSending(false);
          return;
        }
        setScheduleError("");
        const signedEvent = scheduleAttempt ?? event;
        setScheduleAttempt(signedEvent);
        await schedulePost(signedEvent, publishAt, secretKey, editingScheduled?.id);
        setScheduleAttempt(null);
        setText("");
        setScheduledAt("");
        setScheduleEnabled(false);
        onScheduleSaved?.();
        return;
      }
      await relay.publish(event);
      setText("");
      reply?.close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function submitEvent(e: FormEvent) {
    e.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle || !startDate || !connected) return;

    setSending(true);
    setError("");
    try {
      const activeKind: CalendarKind = editingEvent ? editingEvent.kind : eventKind;
      const dTag = editingEvent ? editingEvent.dTag : slugifyDTag(cleanTitle);
      const tags: string[][] = [
        ["d", dTag],
        ["title", cleanTitle],
      ];

      if (activeKind === 31922) {
        tags.push(["start", startDate]);
        if (endDate && endDate >= startDate) {
          tags.push(["end", addDaysToIsoDate(endDate, 1)]);
        }
      } else {
        if (!startTime) {
          setError("Please choose a start time.");
          setSending(false);
          return;
        }
        const startTs = istDateTimeToUnix(startDate, startTime);
        tags.push(["start", String(startTs)]);
        tags.push(["start_tzid", "Asia/Kolkata"]);
        if (endTime || endDate) {
          const effectiveEndDate = endDate || startDate;
          const effectiveEndTime = endTime || startTime;
          let endTs = istDateTimeToUnix(effectiveEndDate, effectiveEndTime);
          if (!endDate && endTs <= startTs) {
            endTs += 24 * 60 * 60;
          } else if (endTs <= startTs) {
            setError("End date and time must be after start.");
            setSending(false);
            return;
          }
          tags.push(["end", String(endTs)]);
        }
      }

      if (location.trim()) {
        tags.push(["location", location.trim()]);
      }

      // Preserve any existing tags that the edit form doesn't manage directly (such as seeded #quiz tags).
      const seenHashtags = new Set<string>();
      if (editingEvent) {
        for (const existingTag of editingEvent.rawTags) {
          if (!Array.isArray(existingTag) || existingTag.length === 0) continue;
          if (!MANAGED_EVENT_TAGS.has(existingTag[0])) {
            tags.push([...existingTag]);
          } else if (existingTag[0] === "t" && typeof existingTag[1] === "string") {
            const normalized = existingTag[1].toLowerCase();
            if (!seenHashtags.has(normalized)) {
              seenHashtags.add(normalized);
              tags.push(["t", normalized]);
            }
          }
        }
      }
      for (const tag of hashtagTags(`${cleanTitle}\n${description}`)) {
        if (!seenHashtags.has(tag[1])) {
          seenHashtags.add(tag[1]);
          tags.push(tag);
        }
      }

      const event = finalizeEvent(
        {
          kind: activeKind,
          created_at: Math.floor(Date.now() / 1000),
          tags,
          content: description.trim(),
        },
        secretKey,
      );
      await relay.publish(event);
      resetEventForm();
      if (editingEvent && onCancelEdit) {
        onCancelEdit();
      } else {
        setMode("post");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  const showEventForm = Boolean(editingEvent) || (canCreateEvents && mode === "event");
  const isWholeDay = editingEvent ? editingEvent.kind === 31922 : eventKind === 31922;

  return (
    <section className="composer">
      {canCreateEvents && !editingEvent && (
        <div className="composer-tabs" role="tablist" aria-label="Composer mode">
          <button
            type="button"
            className={mode === "post" ? "tab active" : "tab"}
            onClick={() => (setMode("post"), setError(""))}
          >
            Post
          </button>
          <button
            type="button"
            className={mode === "event" ? "tab active" : "tab"}
            onClick={() => (setMode("event"), setError(""))}
          >
            Event
          </button>
        </div>
      )}

      {!showEventForm ? (
        <form onSubmit={submitPost}>
          <textarea
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setScheduleAttempt(null);
            }}
            placeholder={reply ? "Write a reply…" : "What's happening on campus?"}
            aria-label={reply ? "New reply" : "New post"}
            readOnly={sending}
            rows={3}
          />
          {!reply && (
            <section className="schedule-picker" aria-label="Schedule publication">
              <div className="schedule-picker-heading">
                <div>
                  <strong>
                    {editingScheduled ? "Edit scheduled publication" : "Schedule publication"}
                  </strong>
                  <small>Choose when your post should go live</small>
                </div>
                <label className="schedule-toggle">
                  <input
                    type="checkbox"
                    checked={scheduleEnabled}
                    aria-label="Schedule this post"
                    onChange={(e) => {
                      const enabled = e.target.checked;
                      setScheduleEnabled(enabled);
                      if (enabled && !scheduledAt) setScheduledAt(defaultScheduledTime());
                      if (!enabled) setScheduledAt("");
                      setScheduleError("");
                    }}
                  />
                </label>
              </div>
              {scheduleEnabled && (
                <div className="schedule-fields">
                  <label>
                    Publication date and time
                    <input
                      aria-label="Publication date and time"
                      type="datetime-local"
                      min={localDateTime(new Date())}
                      value={scheduledAt}
                      onChange={(e) => {
                        setScheduledAt(e.target.value);
                        setScheduleAttempt(null);
                        setScheduleError("");
                      }}
                      required
                    />
                  </label>
                  <small className="schedule-zone">
                    Times use your local timezone ·{" "}
                    {Intl.DateTimeFormat().resolvedOptions().timeZone}
                  </small>
                  {scheduleError && (
                    <p className="error" role="alert">
                      {scheduleError}
                    </p>
                  )}
                </div>
              )}
            </section>
          )}
          {!connected && (
            <p className="composer-offline">
              You're offline. You can post again once you're reconnected.
            </p>
          )}
          <div className="composer-footer">
            {error && <p className="error">{error}</p>}
            {reply && (
              <button type="button" className="link" disabled={sending} onClick={reply.close}>
                Cancel
              </button>
            )}
            <button type="submit" disabled={sending || !connected || !text.trim()}>
              {sending
                ? scheduleEnabled
                  ? "Scheduling…"
                  : "Posting…"
                : reply
                  ? "Send reply"
                  : scheduleEnabled
                    ? "Schedule post"
                    : "Post"}
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={submitEvent}>
          <div className="event-form-header">
            <strong>{editingEvent ? "Edit event" : "New campus event"}</strong>
            {!editingEvent && (
              <div className="event-kind-toggle">
                <button
                  type="button"
                  className={eventKind === 31923 ? "tab active" : "tab"}
                  onClick={() => setEventKind(31923)}
                  disabled={!connected}
                >
                  Set time
                </button>
                <button
                  type="button"
                  className={eventKind === 31922 ? "tab active" : "tab"}
                  onClick={() => setEventKind(31922)}
                  disabled={!connected}
                >
                  Whole day
                </button>
              </div>
            )}
          </div>

          <label>
            Title
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="General Quiz"
              disabled={!connected}
              required
            />
          </label>

          <div className="event-form-grid">
            <label>
              Date
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                disabled={!connected}
                required
              />
            </label>

            {isWholeDay ? (
              <label>
                End date (optional)
                <input
                  type="date"
                  value={endDate}
                  min={startDate || undefined}
                  onChange={(e) => setEndDate(e.target.value)}
                  disabled={!connected}
                />
              </label>
            ) : (
              <>
                <label>
                  Start time (IST)
                  <input
                    type="time"
                    value={startTime}
                    onChange={(e) => setStartTime(e.target.value)}
                    disabled={!connected}
                    required
                  />
                </label>
                <label>
                  End date (optional)
                  <input
                    type="date"
                    value={endDate}
                    min={startDate || undefined}
                    onChange={(e) => setEndDate(e.target.value)}
                    disabled={!connected}
                  />
                </label>
                <label>
                  End time (optional)
                  <input
                    type="time"
                    value={endTime}
                    onChange={(e) => setEndTime(e.target.value)}
                    disabled={!connected}
                  />
                </label>
              </>
            )}

            <label>
              Place
              <input
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="LHC"
                disabled={!connected}
              />
            </label>
          </div>

          <label>
            Details (optional)
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Teams of two, no registration."
              rows={2}
              disabled={!connected}
            />
          </label>

          {!connected && (
            <p className="composer-offline">
              You're offline. You can publish events again once you're reconnected.
            </p>
          )}

          <div className="composer-footer">
            {error && <p className="error">{error}</p>}
            {editingEvent && onCancelEdit && (
              <button
                type="button"
                className="link"
                onClick={() => {
                  resetEventForm();
                  onCancelEdit();
                }}
              >
                Cancel
              </button>
            )}
            <button type="submit" disabled={sending || !connected || !title.trim() || !startDate}>
              {sending ? "Saving…" : editingEvent ? "Save changes" : "Publish event"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
