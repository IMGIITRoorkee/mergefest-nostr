import { useEffect, useState } from "react";
import {
  describeChange,
  signupRequest,
  signupsChanged,
  type EventDetails,
  type SignupStatus,
} from "../lib/signups";

type Props = {
  secret: Uint8Array;
  workshop: string;
  capacity: string;
  /** What the card shows. Saved on joining, to say later what changed. */
  details: EventDetails;
};

function sameDetails(a: EventDetails, b: EventDetails) {
  return a.start === b.start && a.end === b.end && a.place === b.place;
}

export function Registration({ secret, workshop, capacity, details }: Props) {
  const [status, setStatus] = useState<SignupStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | undefined;
    let timer: number;
    function reconnect() {
      if (disposed) return;
      setError("Reconnecting to sign-ups…");
      timer = window.setTimeout(connect, 3000);
    }
    async function connect() {
      try {
        const result = await signupRequest(secret, { workshop, action: "ticket" });
        if (!result) {
          if (!disposed) {
            setStatus(undefined);
            setError("Sign-ups unavailable. Check your membership and event availability.");
          }
          return;
        }
        const { ticket, ...snapshot } = result;
        if (disposed) return;
        setStatus(snapshot as SignupStatus);
        setError("");
        const url = new URL("/api/registrations/live", location.origin);
        url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        const live = new WebSocket(url);
        socket = live;
        live.onopen = () => live.send(ticket);
        live.onmessage = (event) => {
          if (!disposed) setStatus(JSON.parse(event.data));
        };
        live.onclose = reconnect;
      } catch {
        reconnect();
      }
    }
    void connect();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      socket?.close();
    };
  }, [secret, workshop, refresh]);

  const registered = status && (status.seated || status.position > 0);
  async function change() {
    if (!status) return;
    setBusy(true);
    try {
      const { revision } = status;
      await signupRequest(
        secret,
        registered
          ? { workshop, action: "leave", revision }
          : { workshop, action: "join", revision, seen: details },
      );
    } catch {
      setError("Reply unavailable. Checking your registration…");
    } finally {
      // A lost reply can still mean success. Read a fresh snapshot before another action.
      setStatus(undefined);
      setRefresh((value) => value + 1);
      setBusy(false);
      signupsChanged();
    }
  }
  async function gotIt(seen: EventDetails) {
    setBusy(true);
    try {
      await signupRequest(secret, { workshop, action: "seen", seen });
      // Only this message: if the event changed again meanwhile, the relay sends the newer one.
      setStatus((now) =>
        now?.changed && sameDetails(now.changed.new, seen) ? { ...now, changed: undefined } : now,
      );
    } catch {
      // The message stays, so they can press it again.
    } finally {
      setBusy(false);
      signupsChanged();
    }
  }
  return (
    <section aria-label="Event sign-ups">
      <p aria-live="polite">
        {error ||
          (!status
            ? "Checking places…"
            : status.taken !== undefined
              ? `${status.taken} of ${capacity} places taken · ${status.waiting} waiting`
              : status.seated
                ? "You have a seat"
                : status.position
                  ? `Waitlist position: ${status.position}`
                  : status.available
                    ? `${status.available} of ${capacity} places available`
                    : "Full · Waitlist open")}
      </p>
      {status?.changed && (
        <div className="signup-changes" role="status">
          <p>{describeChange(status.changed)}</p>
          <button
            type="button"
            className="event-btn"
            disabled={busy || !!error}
            onClick={() => status.changed && gotIt(status.changed.new)}
          >
            Got it
          </button>
        </div>
      )}
      {status && status.taken === undefined && (
        <>
          {!registered && (
            <p>The relay sees your public key. Sign-ups are private. The club sees counts only.</p>
          )}
          <button type="button" className="event-btn" disabled={busy || !!error} onClick={change}>
            {status.seated
              ? "Give up seat"
              : status.position
                ? "Leave waitlist"
                : status.available
                  ? "Sign up"
                  : "Join waitlist"}
          </button>
        </>
      )}
    </section>
  );
}
