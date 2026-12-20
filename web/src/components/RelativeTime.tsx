import { useSyncExternalStore } from "react";
import { formatFullTime, formatTime } from "../lib/posts";

const MINUTE_MS = 60_000;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (timer === null) {
    timer = setInterval(() => {
      for (const notify of listeners) notify();
    }, MINUTE_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

function getNowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

type Props = {
  createdAt: number;
};

export function RelativeTime({ createdAt }: Props) {
  const now = useSyncExternalStore(subscribe, getNowSeconds);
  return (
    <time
      className="post-time"
      dateTime={new Date(createdAt * 1000).toISOString()}
      title={formatFullTime(createdAt)}
    >
      {formatTime(createdAt, now)}
    </time>
  );
}
