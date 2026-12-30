import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { finalizeEvent, type Event, type Relay } from "nostr-tools";
import { nowSeconds } from "../lib/clock";
import {
  addDaysToIsoDate,
  istDateTimeToUnix,
  slugifyDTag,
  unixToIstInputs,
  type CalendarEvent,
  type CalendarKind,
} from "../lib/events";
import { expirationTags, type RemoveAfter } from "../lib/expiry";
import { hashtagTags } from "../lib/hashtags";
import { NoticeForm } from "./LongNotice";
import { PollComposer } from "./PollComposer";
import { replyTags } from "../lib/threads";
import { publicKeyOf } from "../lib/keys";
import { signAndPublishAsClub, type ManagedClub } from "../lib/clubSigner";

import type { Handles } from "../lib/handles";
import { mentionTags } from "../lib/mentions";
import { MentionInput } from "./MentionInput";

export type ReplyDraft = { text: string; removeAfter: RemoveAfter; removeAt: string };

type Props = {
  handles?: Handles;
  relay: Relay;
  secretKey: Uint8Array;
  /** Whether there's a relay to post to. Without one you can write, but not post. */
  connected: boolean;
  /** Sends a post to all your write relays. Without it, posts go to `relay` only. */
  publishPost?: (event: Event) => Promise<unknown>;
  reply?: {
    parent: Event;
    close: () => void;
    initial?: ReplyDraft;
    save?: (draft: ReplyDraft) => void;
  };
  canCreateEvents?: boolean;
  isClub?: boolean;
  clubs?: ManagedClub[];
  myHandle?: string;
  editingEvent?: CalendarEvent | null;
  onCancelEdit?: () => void;
};

const MANAGED_EVENT_TAGS = new Set(["d", "title", "name", "start", "end", "t"]);

/** Where an account's unsent post is kept. Keyed by public key; the secret key is never stored. */
export function draftStorageKey(pubkey: string) {
  return `chaupal:draft:${pubkey}`;
}

// Storage can throw (private mode, quota, disabled). A lost draft is better than a broken composer.
function readDraft(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeDraft(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Ignore: see readDraft.
  }
}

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
  handles,
  secretKey,
  connected,
  publishPost,
  reply,
  canCreateEvents = false,
  isClub = false,
  clubs,
  myHandle,
  editingEvent = null,
  onCancelEdit,
}: Props) {
  const initial = initialEventFields(editingEvent);
  const [mode, setMode] = useState<"post" | "event" | "poll" | "notice">(initial.mode);
  const draftKey = draftStorageKey(publicKeyOf(secretKey));
  const [text, setText] = useState(() =>
    reply ? (reply.initial?.text ?? "") : readDraft(draftKey),
  );
  const [removeAfter, setRemoveAfter] = useState<RemoveAfter>(
    reply?.initial?.removeAfter ?? "never",
  );
  const [removeAt, setRemoveAt] = useState(reply?.initial?.removeAt ?? "");

  const saveReply = reply?.save;
  useEffect(() => {
    saveReply?.({ text, removeAfter, removeAt });
  }, [text, removeAfter, removeAt, saveReply]);
  const removeAfterId = useId();
  const postAsId = useId();
  const [postAs, setPostAs] = useState("self");
  const selectedClub =
    !editingEvent && clubs ? (clubs.find((c) => c.pubkey === postAs) ?? null) : null;
  const [loadedDraftKey, setLoadedDraftKey] = useState(draftKey);
  if (loadedDraftKey !== draftKey) {
    // Switched accounts: show that account's draft, not the previous one's.
    setLoadedDraftKey(draftKey);
    if (!reply) setText(readDraft(draftKey));
    setRemoveAfter("never");
    setRemoveAt("");
  }

  // What this tab last saved or loaded. Another tab may have saved something newer since.
  const savedRef = useRef("");
  useEffect(() => {
    // A reply is its own short-lived box: it neither loads nor overwrites the post draft.
    if (reply || loadedDraftKey !== draftKey) return;
    if (text) {
      writeDraft(draftKey, text);
    } else {
      // Emptying the box removes the draft only if it is still the one this tab saved, so
      // posting here never deletes a newer draft typed in another tab.
      const stored = readDraft(draftKey);
      if (stored === "" || stored === savedRef.current) writeDraft(draftKey, "");
    }
    savedRef.current = text;
  }, [draftKey, loadedDraftKey, reply, text]);

  // Event fields (NIP-52)
  const [eventKind, setEventKind] = useState<CalendarKind>(initial.eventKind);
  const [title, setTitle] = useState(initial.title);
  const [startDate, setStartDate] = useState(initial.startDate);
  const [endDate, setEndDate] = useState(initial.endDate);
  const [startTime, setStartTime] = useState(initial.startTime);
  const [endTime, setEndTime] = useState(initial.endTime);
  const [capacity, setCapacity] = useState(
    editingEvent?.rawTags.find((t) => t[0] === "capacity")?.[1] ?? "",
  );
  const [location, setLocation] = useState(initial.location);
  const [description, setDescription] = useState(initial.description);

  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  // State updates are async, so a fast double submit could slip past `sending`.
  const sendingRef = useRef(false);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function resetEventForm() {
    setTitle("");
    setStartDate("");
    setEndDate("");
    setStartTime("18:00");
    setEndTime("");
    setLocation("");
    setCapacity("");
    setDescription("");
  }

  async function submitPost(e: FormEvent) {
    e.preventDefault();
    const submitted = text;
    const content = submitted.trim();
    if (!content || !connected || sendingRef.current) return;
    const now = nowSeconds();
    const expiration = expirationTags(removeAfter, removeAt, now);
    if (!expiration) {
      setError("Pick a time in the future for the post to be removed.");
      return;
    }

    sendingRef.current = true;
    setSending(true);
    setError("");
    try {
      const template = {
        kind: 1,
        created_at: now,
        tags: [
          ...mentionTags(content, reply ? replyTags(reply.parent) : []),
          ...hashtagTags(content),
          ...expiration,
        ],
        content,
      };
      if (selectedClub) {
        await signAndPublishAsClub(relay, secretKey, selectedClub.pubkey, template);
      } else {
        const event = finalizeEvent(template, secretKey);
        await (publishPost ? publishPost(event) : relay.publish(event));
      }
      // Only forget the draft once the relay has accepted the post, and only if the box still
      // holds what was posted: text typed while waiting is a newer draft and stays.
      setText((current) => (current === submitted ? "" : current));
      // The next post stays unless you ask again, so nothing disappears by surprise.
      setRemoveAfter("never");
      setRemoveAt("");
      reply?.close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  function handlePostKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Ctrl/Cmd+Enter posts; plain Enter stays a newline. Skip while an IME is composing text.
    if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.currentTarget.form?.requestSubmit();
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

      // The form only shows minutes and hides same-day end dates.
      // Compare each endpoint separately before converting the displayed values.
      const keepStart =
        editingEvent && startDate === initial.startDate && startTime === initial.startTime;
      const keepEnd = editingEvent && endDate === initial.endDate && endTime === initial.endTime;

      if (activeKind === 31922) {
        tags.push(["start", startDate]);
        if (keepEnd && editingEvent.end) {
          if (editingEvent.end <= startDate) {
            setError("End date must not be before start.");
            return;
          }
          tags.push(["end", editingEvent.end]);
        } else if (endDate && endDate >= startDate) {
          tags.push(["end", addDaysToIsoDate(endDate, 1)]);
        }
      } else {
        if (!startTime) {
          setError("Please choose a start time.");
          setSending(false);
          return;
        }
        const startTs = keepStart
          ? Number(editingEvent.start)
          : istDateTimeToUnix(startDate, startTime);
        tags.push(["start", String(startTs)]);
        if (!editingEvent && isClub && capacity) tags.push(["capacity", capacity]);
        if (!editingEvent) tags.push(["start_tzid", "Asia/Kolkata"]);
        if (endTime || endDate) {
          const effectiveEndDate = endDate || startDate;
          const effectiveEndTime = endTime || startTime;
          let endTs =
            keepEnd && editingEvent.end
              ? Number(editingEvent.end)
              : istDateTimeToUnix(effectiveEndDate, effectiveEndTime);
          if (!keepEnd && !endDate && endTs <= startTs) {
            endTs += 24 * 60 * 60;
          } else if (endTs <= startTs) {
            setError("End date and time must be after start.");
            setSending(false);
            return;
          }
          tags.push(["end", String(endTs)]);
        }
      }

      // Only the first venue is visible in the editor.
      const firstLocation = editingEvent?.rawTags.find(([key]) => key === "location");
      if (!firstLocation && location.trim()) {
        tags.push(["location", location.trim()]);
      }

      // Preserve any existing tags that the edit form doesn't manage directly (such as seeded #quiz tags).
      const seenHashtags = new Set<string>();
      if (editingEvent) {
        const removedEnd = activeKind === 31923 && editingEvent.end && !endTime && !endDate;
        for (const existingTag of editingEvent.rawTags) {
          if (!Array.isArray(existingTag) || existingTag.length === 0) continue;
          if (existingTag === firstLocation && location.trim() !== initial.location) {
            if (location.trim()) tags.push(["location", location.trim()]);
            continue;
          }
          if (removedEnd && existingTag[0] === "end_tzid") continue;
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

      const template = {
        kind: activeKind,
        created_at: nowSeconds(),
        tags,
        content: description.trim(),
      };
      if (selectedClub) {
        await signAndPublishAsClub(relay, secretKey, selectedClub.pubkey, template);
      } else {
        const event = finalizeEvent(template, secretKey);
        await relay.publish(event);
      }
      // Another event may have been opened for editing meanwhile, so leave its form alone.
      if (!mountedRef.current) return;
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

  const allowEventTab = Boolean(canCreateEvents || selectedClub);
  const showEventForm = Boolean(editingEvent) || (allowEventTab && mode === "event");
  const isWholeDay = editingEvent ? editingEvent.kind === 31922 : eventKind === 31922;

  return (
    <section className="composer">
      {!editingEvent && clubs && clubs.length > 0 && (
        <div className="post-as">
          <label htmlFor={postAsId}>Post as</label>
          <select
            id={postAsId}
            value={selectedClub ? selectedClub.pubkey : "self"}
            onChange={(e) => {
              const next = e.target.value;
              setPostAs(next);
              setError("");
              if (next !== "self" && (mode === "poll" || mode === "notice")) {
                setMode("post");
              }
            }}
            disabled={sending}
          >
            <option value="self">{myHandle ? `@${myHandle}` : "Yourself"}</option>
            {clubs.map((club) => (
              <option key={club.pubkey} value={club.pubkey}>
                {club.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {!reply && !editingEvent && (
        <>
          <div className="composer-tabs" role="group" aria-label="Composer mode">
            {(["post", "poll", "event", "notice"] as const).map((item) =>
              (item === "event" && !allowEventTab) ||
              (selectedClub && (item === "poll" || item === "notice")) ? null : (
                <button
                  type="button"
                  key={item}
                  aria-pressed={mode === item}
                  className={mode === item ? "tab active" : "tab"}
                  onClick={() => {
                    setMode(item);
                    setError("");
                  }}
                >
                  {{ post: "Note", poll: "Poll", event: "Event", notice: "Long notice" }[item]}
                </button>
              ),
            )}
          </div>
          <NoticeForm
            hidden={mode !== "notice"}
            secretKey={secretKey}
            connected={connected}
            publish={publishPost ?? ((notice) => relay.publish(notice))}
            onDone={() => setMode("post")}
          />
          <PollComposer
            hidden={mode !== "poll"}
            relay={relay}
            secretKey={secretKey}
            connected={connected}
          />
        </>
      )}

      {(mode === "poll" || mode === "notice") && !editingEvent ? null : !showEventForm ? (
        <form onSubmit={submitPost}>
          <MentionInput
            relay={relay}
            handles={handles}
            value={text}
            onChange={setText}
            onKeyDown={handlePostKeyDown}
            placeholder={reply ? "Write a reply…" : "What's happening on campus?"}
            aria-label={reply ? "New reply" : "New post"}
            readOnly={sending}
            rows={3}
          />
          {!connected && (
            <p className="composer-offline">
              You're offline. You can post again once you're reconnected.
            </p>
          )}
          <div className="remove-after">
            <label htmlFor={removeAfterId}>Remove after</label>
            <select
              id={removeAfterId}
              value={removeAfter}
              onChange={(e) => (setRemoveAfter(e.target.value as RemoveAfter), setError(""))}
              disabled={sending}
            >
              <option value="never">Never</option>
              <option value="1d">1 day</option>
              <option value="7d">7 days</option>
              <option value="custom">A date and time</option>
            </select>
            {removeAfter === "custom" && (
              <input
                type="datetime-local"
                aria-label="Remove at (IST)"
                value={removeAt}
                max="9999-12-31T23:59"
                onChange={(e) => (setRemoveAt(e.target.value), setError(""))}
                disabled={sending}
              />
            )}
            {removeAfter === "custom" && <span>IST</span>}
          </div>
          <div className="composer-footer">
            {error && <p className="error">{error}</p>}
            {reply && (
              <button type="button" className="link" disabled={sending} onClick={reply.close}>
                Cancel
              </button>
            )}
            <button type="submit" disabled={sending || !connected || !text.trim()}>
              {sending ? "Posting…" : reply ? "Send reply" : "Post"}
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
                  disabled={sending || !connected}
                >
                  Set time
                </button>
                <button
                  type="button"
                  className={eventKind === 31922 ? "tab active" : "tab"}
                  onClick={() => setEventKind(31922)}
                  disabled={sending || !connected}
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
              readOnly={sending}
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
                readOnly={sending}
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
                  readOnly={sending}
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
                    readOnly={sending}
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
                    readOnly={sending}
                    disabled={!connected}
                  />
                </label>
                <label>
                  End time (optional)
                  <input
                    type="time"
                    value={endTime}
                    onChange={(e) => setEndTime(e.target.value)}
                    readOnly={sending}
                    disabled={!connected}
                  />
                </label>
              </>
            )}

            {!isWholeDay && isClub && (!editingEvent || capacity) && (
              <label>
                Places (optional, fixed at publication)
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={capacity}
                  readOnly={sending}
                  disabled={!!editingEvent || !connected}
                  onChange={(e) => setCapacity(e.target.value)}
                  placeholder="Leave blank for no sign-ups"
                />
                {editingEvent && (
                  <small>
                    Create a new event to change capacity. Existing seats are protected.
                  </small>
                )}
              </label>
            )}
            <label>
              Place
              <input
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="LHC"
                readOnly={sending}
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
              readOnly={sending}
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
                disabled={sending}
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
