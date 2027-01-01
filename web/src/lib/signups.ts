import { finalizeEvent, nip98 } from "nostr-tools";
import { nowSeconds } from "./clock";
import { formatEventSchedule, isValidUnixSeconds } from "./events";

/** The event details a sign-up remembers, as the event's tags have them. */
export type EventDetails = { start: string; end: string; place: string };

export type SignupStatus = {
  revision: number;
  seated: boolean;
  position: number;
  available: number;
  taken?: number;
  waiting?: number;
  /** Set while the event differs from what this person last saw. */
  changed?: {
    title: string;
    /** `removed` means the last thing they saw was that the event was gone. */
    old: Partial<EventDetails> & { removed?: boolean };
    new: EventDetails;
  };
};

export type SignupChange =
  | ({ workshop: string; removed?: undefined } & SignupStatus &
      Required<Pick<SignupStatus, "changed">>)
  | { workshop: string; removed: true; old: Partial<EventDetails> };

type Payload = {
  action: "join" | "leave" | "status" | "ticket" | "seen" | "changes";
  workshop?: string;
  revision?: number;
  seen?: EventDetails | null;
};

/** Returns null when the relay says the event or the membership isn't there. */
export async function signupRequest(secret: Uint8Array, payload: Payload) {
  const url = new URL("/api/registrations", window.location.origin);
  const authorization = await nip98.getToken(
    url.href,
    "POST",
    (event) => finalizeEvent({ ...event, created_at: nowSeconds() }, secret),
    true,
    payload,
  );
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: authorization, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  if (response.status === 403 || response.status === 404) return null;
  if (!response.ok) throw new Error((await response.json()).detail);
  return response.json();
}

/** Read from the raw tags, so the relay can compare them with the event it has. */
export function detailsOf(tags: string[][]): EventDetails {
  const value = (name: string) => tags.find((t) => t.length > 1 && t[0] === name)?.[1] ?? "";
  return { start: value("start"), end: value("end"), place: value("location") };
}

/** "Fri, 18 Dec 2026, 5:00 pm, LHC 101" */
export function describeDetails({ start, end, place }: Partial<EventDetails>): string {
  const parts: string[] = [];
  if (isValidUnixSeconds(start)) {
    const later = isValidUnixSeconds(end) && Number(end) > Number(start) ? end : undefined;
    const { dateLabel, timeLabel } = formatEventSchedule({ kind: 31923, start, end: later });
    parts.push(dateLabel, timeLabel);
  }
  if (place) parts.push(place);
  return parts.join(", ");
}

/** The old and new details go on their own lines, so they are easy to compare. */
export function describeChange({ title, old, new: now }: NonNullable<SignupStatus["changed"]>) {
  const name = title || "An event you signed up for";
  if (old.removed) return `${name} is back:\n${describeDetails(now)}`;
  return `${name} moved:\n${describeDetails(old)}\n→ ${describeDetails(now)}`;
}

const CHANGED = "chaupal:signups";

/** Call after changing a sign-up, so the message at the top of the app and the card agree. */
export function signupsChanged() {
  window.dispatchEvent(new window.Event(CHANGED));
}

export function onSignupsChanged(listener: () => void) {
  window.addEventListener(CHANGED, listener);
  return () => window.removeEventListener(CHANGED, listener);
}
