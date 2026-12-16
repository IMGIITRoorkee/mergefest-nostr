import { useState, type FormEvent } from "react";
import { finalizeEvent, type Relay } from "nostr-tools";
import {
  addDaysToIsoDate,
  istDateTimeToUnix,
  slugifyDTag,
  unixToIstInputs,
  type CalendarEvent,
  type CalendarKind,
} from "../lib/events";
import { hashtagTags } from "../lib/hashtags";

type Props = {
  relay: Relay;
  secretKey: Uint8Array;
  canCreateEvents?: boolean;
  editingEvent?: CalendarEvent | null;
  onCancelEdit?: () => void;
};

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
  return {
    mode: "event" as const,
    eventKind: 31923 as CalendarKind,
    title: editingEvent.title,
    startDate: startIst.date,
    endDate: "",
    startTime: startIst.time,
    endTime: editingEvent.end ? unixToIstInputs(Number(editingEvent.end)).time : "",
    location: editingEvent.location ?? "",
    description: editingEvent.description,
  };
}

export function Composer({
  relay,
  secretKey,
  canCreateEvents = false,
  editingEvent = null,
  onCancelEdit,
}: Props) {
  const initial = initialEventFields(editingEvent);
  const [mode, setMode] = useState<"post" | "event">(initial.mode);
  const [text, setText] = useState("");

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
    if (!content) return;

    setSending(true);
    setError("");
    try {
      const event = finalizeEvent(
        { kind: 1, created_at: Math.floor(Date.now() / 1000), tags: hashtagTags(content), content },
        secretKey,
      );
      await relay.publish(event);
      setText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function submitEvent(e: FormEvent) {
    e.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle || !startDate) return;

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
        if (endTime) {
          let endTs = istDateTimeToUnix(startDate, endTime);
          if (endTs <= startTs) endTs += 24 * 60 * 60;
          tags.push(["end", String(endTs)]);
        }
      }

      if (location.trim()) {
        tags.push(["location", location.trim()]);
      }
      for (const tag of hashtagTags(`${cleanTitle}\n${description}`)) {
        tags.push(tag);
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
            onChange={(e) => setText(e.target.value)}
            placeholder="What's happening on campus?"
            aria-label="New post"
            rows={3}
          />
          <div className="composer-footer">
            {error && <p className="error">{error}</p>}
            <button type="submit" disabled={sending || !text.trim()}>
              {sending ? "Posting…" : "Post"}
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
                >
                  Set time
                </button>
                <button
                  type="button"
                  className={eventKind === 31922 ? "tab active" : "tab"}
                  onClick={() => setEventKind(31922)}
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
                required
              />
            </label>

            {(editingEvent ? editingEvent.kind === 31922 : eventKind === 31922) ? (
              <label>
                End date (optional)
                <input
                  type="date"
                  value={endDate}
                  min={startDate || undefined}
                  onChange={(e) => setEndDate(e.target.value)}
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
                    required
                  />
                </label>
                <label>
                  End time (optional)
                  <input type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} />
                </label>
              </>
            )}

            <label>
              Place
              <input
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="LHC"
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
            />
          </label>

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
            <button type="submit" disabled={sending || !title.trim() || !startDate}>
              {sending ? "Saving…" : editingEvent ? "Save changes" : "Publish event"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
