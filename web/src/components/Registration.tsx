import { finalizeEvent, nip98 } from "nostr-tools";
import { useEffect, useState } from "react";
import { nowSeconds } from "../lib/clock";

type Status = {
  revision: number;
  seated: boolean;
  position: number;
  available: number;
  taken?: number;
  waiting?: number;
};

async function request(secret: Uint8Array, workshop: string, action: string, revision?: number) {
  const url = new URL("/api/registrations", window.location.origin);
  const payload = { workshop, action, revision };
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

type Props = { secret: Uint8Array; workshop: string; capacity: string };

export function Registration({ secret, workshop, capacity }: Props) {
  const [status, setStatus] = useState<Status>();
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
        const result = await request(secret, workshop, "ticket");
        if (!result) {
          if (!disposed) {
            setStatus(undefined);
            setError("Sign-ups unavailable. Check your membership and event availability.");
          }
          return;
        }
        const { ticket, ...snapshot } = result;
        if (disposed) return;
        setStatus(snapshot as Status);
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
      await request(secret, workshop, registered ? "leave" : "join", status.revision);
    } catch {
      setError("Reply unavailable. Checking your registration…");
    } finally {
      // A lost reply can still mean success. Read a fresh snapshot before another action.
      setStatus(undefined);
      setRefresh((value) => value + 1);
      setBusy(false);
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
