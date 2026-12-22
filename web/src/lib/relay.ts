import { useEffect, useState } from "react";
import { Relay } from "nostr-tools";
import { watchClock } from "./clock";

// The relay is the Python server in server/. On your own computer it runs on port 8000.
// Using the page's own host name means it also works when you open the app from your
// phone over Wi-Fi.
export const RELAY_URL: string =
  import.meta.env.VITE_RELAY_URL || `ws://${window.location.hostname}:8000`;

export type Status = "connected" | "connecting" | "disconnected";

// Without a limit, an attempt on bad Wi-Fi can hang for minutes and hold up the next one.
const CONNECT_TIMEOUT_MS = 10_000;
const MAX_RETRY_DELAY_MS = 30_000;

/** How long to wait after this many failures in a row: 1, 2, 4, 8, 16, then always 30 s. */
function retryDelay(failures: number): number {
  return Math.min(1000 * 2 ** failures, MAX_RETRY_DELAY_MS);
}

/**
 * Stay connected to the relay, trying again whenever the connection drops, and disconnect
 * when the component goes away.
 *
 * `relay` is null only until the first connection. After a drop it stays the old, closed
 * relay until a new one is connected, because the feed and composer are only on the page
 * while there is a relay: going back to null would lose the posts and any draft.
 */
export function useRelay(url: string): { relay: Relay | null; status: Status; error: string } {
  const [relay, setRelay] = useState<Relay | null>(null);
  const [status, setStatus] = useState<Status>("connecting");
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    let current: Relay | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let everConnected = false;
    let stopClock = () => {};

    async function connect() {
      try {
        // We retry ourselves instead of using nostr-tools' enableReconnect: it gives up if
        // the first connection fails, has its own delays, and doesn't call onclose when the
        // connection drops, so we couldn't show the status.
        //
        // enablePing is for Wi-Fi drops. The browser may not notice those for a long time,
        // but an unanswered ping closes the connection within about 50 s.
        const next = new Relay(url, { enablePing: true });
        current = next;
        await next.connect({ timeout: CONNECT_TIMEOUT_MS });
        if (cancelled) return;
        // Set only now, because a failed attempt calls onclose as well as throwing, and
        // that would start two retries.
        next.onclose = retryLater;
        failures = 0;
        everConnected = true;
        stopClock = watchClock(url);
        setRelay(next);
        setStatus("connected");
        setError("");
      } catch {
        if (cancelled) return;
        // After a drop, the status dot and the composer say what's wrong instead.
        if (!everConnected) {
          setError(`Can't reach the relay at ${url}. Is the server running? Trying again…`);
        }
        retryLater();
      }
    }

    function retryLater() {
      // Closing the relay ourselves also calls onclose.
      if (cancelled) return;
      stopClock();
      setStatus("disconnected");
      retryTimer = setTimeout(() => {
        setStatus("connecting");
        connect();
      }, retryDelay(failures));
      failures += 1;
    }

    connect();

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      stopClock();
      current?.close();
    };
  }, [url]);

  return { relay, status, error };
}
