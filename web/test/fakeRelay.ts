import type { Event, Filter } from "nostr-tools";

type Handlers = { onevent: (event: Event) => void; oneose: () => void; onclose?: () => void };

export type FakeSubscription = Handlers & {
  filters: Filter[];
  closed: boolean;
  close: () => void;
  /** Set by the app on the feed's subscription, for messages like VISIBILITY. */
  oncustom?: (message: string[]) => void;
};

/**
 * Stands in for nostr-tools' Relay, with the test deciding when things happen. Like the real
 * one, it calls onclose on a drop, on a failed attempt and when we close it ourselves.
 */
export class FakeRelay {
  /** Every relay made so far, oldest first. */
  static all: FakeRelay[] = [];
  static get latest(): FakeRelay {
    return FakeRelay.all[FakeRelay.all.length - 1];
  }

  connected = false;
  closedByUs = false;
  onclose: (() => void) | null = null;
  subscriptions: FakeSubscription[] = [];
  published: Event[] = [];
  /** How this relay answers a publish: take it, refuse it with this message, or never answer. */
  answer: "accept" | "hang" | { refuse: string } = "accept";

  private settle: { resolve: () => void; reject: (reason: unknown) => void } | null = null;

  constructor(
    public url = "ws://relay.test",
    public options: { enablePing?: boolean } = {},
  ) {
    FakeRelay.all.push(this);
  }

  // What the app calls.

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.settle = { resolve, reject };
    });
  }

  close() {
    this.connected = false;
    this.closedByUs = true;
    this.onclose?.();
  }

  subscribe(filters: Filter[], handlers: Handlers & Record<string, unknown>) {
    const subscription: FakeSubscription = {
      ...handlers,
      filters,
      closed: false,
      close: () => {
        subscription.closed = true;
      },
    };
    this.subscriptions.push(subscription);
    return subscription;
  }

  publish(event: Event): Promise<string> {
    this.published.push(event);
    const answer = this.answer;
    if (answer === "hang") return new Promise(() => {});
    if (answer === "accept") return Promise.resolve("");
    return Promise.reject(new Error(answer.refuse));
  }

  // What the test calls.

  succeed() {
    this.connected = true;
    this.settle?.resolve();
  }

  fail() {
    this.onclose?.();
    this.settle?.reject("connection failed");
  }

  drop() {
    this.connected = false;
    this.onclose?.();
  }
}
