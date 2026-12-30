import { useEffect, useState } from "react";
import { finalizeEvent, Relay, type Event, type Filter } from "nostr-tools";
import { watchClock } from "./clock";

// The relay is the Python server in server/. On your own computer it runs on port 8000.
// Using the page's own host name means it also works when you open the app from your
// phone over Wi-Fi.
export const RELAY_URL: string =
  import.meta.env.VITE_RELAY_URL || `ws://${window.location.hostname}:8000`;

export function isMembersOnly(event: Event) {
  return event.tags.some(([key, value]) => key === "members-only" && value === "1");
}

const authenticated = new WeakSet<Relay>();

// nostr-tools starts AUTH when the challenge arrives. Its auth() shares
// the in-flight promise, so wait for the relay's OK before opening the feed.
export function authenticate(relay: Relay, key: Uint8Array) {
  return new Promise<void>((ready) => {
    // A relay without a configured public URL offers public reads only.
    const fallback = setTimeout(ready, 500);
    relay.onauth = async (template) => {
      clearTimeout(fallback);
      queueMicrotask(async () => {
        try {
          await relay.auth(async (event) => finalizeEvent(event, key));
          authenticated.add(relay);
          // A late challenge may have followed the public fallback.
          for (const subscription of relay.openSubs.values()) subscription.fire();
        } catch {
          // A refused key can still read the public feed.
        } finally {
          ready();
        }
      });
      return finalizeEvent(template, key);
    };
  });
}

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
export function useRelay(
  url: string,
  key: Uint8Array | null = null,
): { relay: Relay | null; status: Status; error: string } {
  const [session, setSession] = useState<{ relay: Relay; key: Uint8Array | null } | null>(null);
  const relay = session?.key === key ? session.relay : null;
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
        const ready = key && "auth" in next ? authenticate(next, key) : null;
        await next.connect({ timeout: CONNECT_TIMEOUT_MS });
        if (cancelled) return;
        // Set only now, because a failed attempt calls onclose as well as throwing, and
        // that would start two retries.
        next.onclose = retryLater;
        failures = 0;
        everConnected = true;
        if (ready) await ready;
        if (cancelled || !next.connected) return;
        stopClock = watchClock(url);
        setSession({ relay: next, key });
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
  }, [url, key]);

  return { relay, status, error };
}

// nostr-tools calls oneose by itself if the relay takes too long to send EOSE. Its usual 4.4 s
// is too soon on bad Wi-Fi: we'd think we had everything when we didn't. This is longer than
// the ping in useRelay takes to notice a dead connection.
export const EOSE_TIMEOUT_MS = 60_000;

export function subscribeToPosts(
  relay: Relay,
  filters: Filter[],
  handlers: {
    onevent: (event: Event) => void;
    oneose: () => void;
    ontimeout: () => void;
    onclose?: () => void;
    onvisibility?: (version: string) => void;
  },
) {
  let active = true;
  // Expire the request before nostr-tools synthesizes EOSE for a partial page.
  const timeout = setTimeout(() => {
    active = false;
    if (relay.connected) handlers.ontimeout();
  }, EOSE_TIMEOUT_MS);
  const subscription = relay.subscribe(filters, {
    label: handlers.onvisibility ? "chaupal-feed" : undefined,
    eoseTimeout: EOSE_TIMEOUT_MS + 1000,
    onevent(event) {
      if (active && (!isMembersOnly(event) || authenticated.has(relay))) handlers.onevent(event);
    },
    oneose() {
      if (!active || !relay.connected) return;
      clearTimeout(timeout);
      handlers.oneose();
    },
    onclose() {
      clearTimeout(timeout);
      if (active && relay.connected) handlers.onclose?.();
      active = false;
    },
  });
  if (handlers.onvisibility) {
    subscription.oncustom = ([kind, , version]) => {
      if (active && kind === "VISIBILITY" && version) handlers.onvisibility?.(version);
    };
  }
  return () => {
    active = false;
    clearTimeout(timeout);
    subscription.close();
  };
}
