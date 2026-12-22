import { useSyncExternalStore } from "react";
import { nowSeconds } from "../lib/clock";
import { formatFullTime, formatTime } from "../lib/posts";

const MINUTE_MS = 60_000;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let now = readNowSeconds();

function readNowSeconds(): number {
  return nowSeconds();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (timer === null) {
    const prev = now;
    now = readNowSeconds();
    timer = setInterval(() => {
      now = readNowSeconds();
      for (const notify of listeners) notify();
    }, MINUTE_MS);
    if (now !== prev) listener();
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
  return now;
}

type Props = {
  createdAt: number;
};

export function RelativeTime({ createdAt }: Props) {
  const current = useSyncExternalStore(subscribe, getNowSeconds);
  return (
    <time
      className="post-time"
      dateTime={new Date(createdAt * 1000).toISOString()}
      title={formatFullTime(createdAt)}
    >
      {formatTime(createdAt, current)}
    </time>
  );
}
