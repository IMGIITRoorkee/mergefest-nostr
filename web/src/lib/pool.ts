// One WebSocket per relay, shared by everything on the page.
//
// Our own relay keeps its connection from useRelay (with the status dot and retries there),
// and is handed to the pool with setMain. Other relays (from your relay list, or the write
// relays of people you follow) are opened here only when something needs them, and closed
// again once nothing has used them for a minute.

import { Relay, type Event, type Filter } from "nostr-tools";
import { nowSeconds } from "./clock";
import { normalizeRelayUrl } from "./relayList";

export type PublishStatus = "sending" | "accepted" | "refused" | "timeout" | "offline";
export type RelayResult = { status: PublishStatus; message?: string };
export type PublishResults = Record<string, RelayResult>;

type Handlers = { onevent: (event: Event) => void; oneose?: () => void };

type Entry = {
  relay: Relay | null;
  connecting: Promise<Relay> | null;
  failures: number;
  /** Don't try again before this time (ms), after a failure. */
  retryAt: number;
  users: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** Called when the connection drops, so subscriptions can start again. */
  ondrop: Set<() => void>;
};

export type PoolOptions = {
  connectTimeoutMs?: number;
  publishTimeoutMs?: number;
  idleMs?: number;
  eoseTimeoutMs?: number;
  makeRelay?: (url: string) => Relay;
};

const MAX_RETRY_DELAY_MS = 30_000;

/**
 * Exponential backoff with equal jitter: [0.5 * base, base] where base is
 * 1, 2, 4, 8, 16, then 30 s, so browsers don't reconnect in lockstep after a restart.
 */
export function retryDelay(failures: number, random: () => number = Math.random): number {
  const base = Math.min(1000 * 2 ** failures, MAX_RETRY_DELAY_MS);
  return Math.round(base * (0.5 + 0.5 * random()));
}

/** Wait for `promise`, but give up after `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (reason) => {
        clearTimeout(timer);
        reject(reason);
      },
    );
  });
}

export class RelayPool {
  private entries = new Map<string, Entry>();
  private mainUrl = "";
  private mainRelay: Relay | null = null;
  private mainListeners = new Set<() => void>();
  readonly connectTimeoutMs: number;
  readonly publishTimeoutMs: number;
  readonly idleMs: number;
  readonly eoseTimeoutMs: number;
  private makeRelay: (url: string) => Relay;

  constructor(options: PoolOptions = {}) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.publishTimeoutMs = options.publishTimeoutMs ?? 8_000;
    this.idleMs = options.idleMs ?? 60_000;
    this.eoseTimeoutMs = options.eoseTimeoutMs ?? 8_000;
    this.makeRelay = options.makeRelay ?? ((url) => new Relay(url, { enablePing: true }));
  }

  /** Our relay and its current connection from useRelay. */
  setMain(url: string, relay: Relay | null) {
    this.mainUrl = normalizeRelayUrl(url) ?? url;
    if (relay === this.mainRelay) return;
    this.mainRelay = relay;
    for (const listener of [...this.mainListeners]) listener();
  }

  isMain(url: string) {
    return url === this.mainUrl;
  }

  /** How many sockets the pool itself has open (not counting our relay). */
  get openCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.relay?.connected) count += 1;
    return count;
  }

  private entry(url: string): Entry {
    let entry = this.entries.get(url);
    if (!entry) {
      entry = {
        relay: null,
        connecting: null,
        failures: 0,
        retryAt: 0,
        users: 0,
        ondrop: new Set(),
      };
      this.entries.set(url, entry);
    }
    return entry;
  }

  /**
   * The open connection to `url`, connecting first if needed. Several callers asking at
   * once share one attempt. Rejects at once while a failed relay is waiting to retry.
   */
  connect(url: string): Promise<Relay> {
    if (this.isMain(url)) {
      const main = this.mainRelay;
      return main?.connected ? Promise.resolve(main) : Promise.reject(new Error("offline"));
    }
    const entry = this.entry(url);
    if (entry.relay?.connected) return Promise.resolve(entry.relay);
    if (entry.connecting) return entry.connecting;
    if (Date.now() < entry.retryAt) return Promise.reject(new Error("offline"));

    const relay = this.makeRelay(url);
    entry.connecting = withTimeout(
      relay.connect({ timeout: this.connectTimeoutMs }),
      this.connectTimeoutMs,
    ).then(
      () => {
        entry.connecting = null;
        entry.relay = relay;
        entry.failures = 0;
        entry.retryAt = 0;
        relay.onclose = () => {
          if (entry.relay !== relay) return;
          entry.relay = null;
          for (const listener of [...entry.ondrop]) listener();
        };
        this.idleCheck(url);
        return relay;
      },
      (reason) => {
        entry.connecting = null;
        entry.retryAt = Date.now() + retryDelay(entry.failures);
        entry.failures += 1;
        relay.onclose = null;
        try {
          relay.close();
        } catch {
          // It never opened.
        }
        throw reason instanceof Error ? reason : new Error(String(reason));
      },
    );
    return entry.connecting;
  }

  /** Milliseconds until `url` may be tried again (0 if now). */
  retryIn(url: string): number {
    const entry = this.entries.get(url);
    return entry ? Math.max(0, entry.retryAt - Date.now()) : 0;
  }

  private idleCheck(url: string) {
    const entry = this.entries.get(url);
    if (!entry) return;
    clearTimeout(entry.idleTimer);
    if (entry.users > 0) return;
    entry.idleTimer = setTimeout(() => {
      if (entry.users > 0 || !entry.relay) return;
      const relay = entry.relay;
      entry.relay = null;
      relay.close();
    }, this.idleMs);
  }

  /**
   * Send `event` to every relay in `urls` at once, calling `onresult` as each one answers.
   * A slow or dead relay is given up on after publishTimeoutMs, and never holds up the rest.
   */
  async publish(
    urls: string[],
    event: Event,
    onresult?: (url: string, result: RelayResult) => void,
  ): Promise<PublishResults> {
    const results: PublishResults = {};
    const report = (url: string, result: RelayResult) => {
      results[url] = result;
      onresult?.(url, result);
    };
    await Promise.allSettled(
      [...new Set(urls)].map(async (url) => {
        report(url, { status: "sending" });
        const entry = this.isMain(url) ? null : this.entry(url);
        if (entry) entry.users += 1;
        try {
          let relay: Relay;
          try {
            relay = await this.connect(url);
          } catch {
            report(url, { status: "offline" });
            return;
          }
          try {
            await withTimeout(relay.publish(event), this.publishTimeoutMs);
            report(url, { status: "accepted" });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            report(
              url,
              message === "timeout" || /timed? ?out/i.test(message)
                ? { status: "timeout" }
                : { status: "refused", message },
            );
          }
        } finally {
          if (entry) {
            entry.users -= 1;
            this.idleCheck(url);
          }
        }
      }),
    );
    return results;
  }

  /**
   * Keep a subscription open on `url`: connect, subscribe, and after a failure or a drop
   * try again later, asking only for what came since the newest event seen. `oneose` is
   * called once, after the first EOSE or failure, so a dead relay can't keep a feed loading.
   */
  subscribe(url: string, filters: Filter[], handlers: Handlers): { close: () => void } {
    let closed = false;
    let sub: { close: () => void } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let newest = 0;
    let settled = false;
    let failures = 0;
    const main = this.isMain(url);
    const entry = main ? null : this.entry(url);
    if (entry) {
      entry.users += 1;
      clearTimeout(entry.idleTimer);
    }

    const settle = () => {
      if (settled || closed) return;
      settled = true;
      handlers.oneose?.();
    };

    const restart = () => {
      if (closed) return;
      sub = null;
      clearTimeout(timer);
      const wait = main ? 0 : Math.max(this.retryIn(url), retryDelay(failures));
      failures += 1;
      // Our relay is retried by useRelay; we start again when it hands us the new one.
      if (main) return;
      timer = setTimeout(start, wait);
    };

    const start = async () => {
      if (closed) return;
      let relay: Relay;
      try {
        relay = await this.connect(url);
      } catch {
        settle();
        restart();
        return;
      }
      if (closed) return;
      failures = 0;
      const since = newest > 0 ? newest - 60 : undefined;
      const current = since === undefined ? filters : filters.map((f) => ({ ...f, since }));
      sub = relay.subscribe(current, {
        eoseTimeout: this.eoseTimeoutMs,
        onevent: (event) => {
          newest = Math.max(newest, Math.min(event.created_at, nowSeconds()));
          handlers.onevent(event);
        },
        oneose: settle,
      });
    };

    const ondrop = () => restart();
    const onmain = () => {
      sub = null;
      if (this.mainRelay?.connected) start();
    };
    if (entry) entry.ondrop.add(ondrop);
    if (main) this.mainListeners.add(onmain);
    start();

    return {
      close: () => {
        closed = true;
        clearTimeout(timer);
        try {
          sub?.close();
        } catch {
          // The connection is already gone.
        }
        if (entry) {
          entry.ondrop.delete(ondrop);
          entry.users -= 1;
          this.idleCheck(url);
        }
        if (main) this.mainListeners.delete(onmain);
      },
    };
  }

  /** Close every socket the pool opened. */
  closeAll() {
    for (const entry of this.entries.values()) {
      clearTimeout(entry.idleTimer);
      entry.relay?.close();
      entry.relay = null;
    }
    this.entries.clear();
  }
}
