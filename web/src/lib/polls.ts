import { useEffect, useState } from "react";
import type { Relay } from "nostr-tools";

export const POLL_KIND = 1068;
export const VOTE_KIND = 1018;

export type PollResults = {
  counts: Record<string, number>;
  voters: number;
  selected: string[];
};

export function usePollResults(relay: Relay, pollId: string, pubkey?: string, closed = false) {
  const url =
    "/api/polls/" +
    encodeURIComponent(pollId) +
    "/results" +
    (pubkey ? "?pubkey=" + encodeURIComponent(pubkey) : "");
  const [snapshot, setSnapshot] = useState<{ url: string; results: PollResults }>();
  const [failedUrl, setFailedUrl] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    let pending = false;

    // Coalesce bursts, but always take another snapshot if a vote arrived mid-request.
    async function refresh() {
      if (controller.signal.aborted) return;
      if (loading) {
        pending = true;
        return;
      }
      loading = true;
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error("Could not load poll results");
        const results: PollResults = await response.json();
        if (!controller.signal.aborted) {
          setSnapshot({ url, results });
          setFailedUrl(undefined);
        }
      } catch {
        if (!controller.signal.aborted) setFailedUrl(url);
      } finally {
        loading = false;
        if (pending) {
          pending = false;
          void refresh();
        }
      }
    }

    if (closed) {
      void refresh();
      return () => controller.abort();
    }

    // EOSE confirms the live subscription is installed before the initial snapshot.
    // useRelay supplies a new relay on reconnect, repeating this handshake.
    const subscription = relay.subscribe([{ kinds: [VOTE_KIND], "#e": [pollId], limit: 0 }], {
      oneose: refresh,
      onevent: refresh,
    });
    return () => {
      controller.abort();
      subscription.close();
    };
  }, [relay, pollId, url, closed]);

  return {
    results: snapshot?.url === url ? snapshot.results : undefined,
    failed: failedUrl === url,
  };
}
export type Poll = {
  id: string;
  question: string;
  options: { id: string; label: string }[];
  multiple: boolean;
  end: number;
};

export function parsePoll(event: import("nostr-tools").Event): Poll | null {
  const tags = (key: string) => event.tags.filter((tag) => tag[0] === key);
  const options = tags("option").map(([, id, label]) => ({ id, label }));
  const types = tags("polltype");
  const ends = tags("endsAt");
  const end = Number(ends[0]?.[1]);
  if (
    event.kind !== POLL_KIND ||
    !event.content.trim() ||
    options.length < 2 ||
    options.length > 10 ||
    options.some(({ id, label }) => !id || !/^[a-zA-Z0-9]+$/.test(id) || !label?.trim()) ||
    new Set(options.map((o) => o.id)).size !== options.length ||
    types.length > 1 ||
    (types.length && !["singlechoice", "multiplechoice"].includes(types[0][1])) ||
    ends.length !== 1 ||
    !/^[0-9]{1,12}$/.test(ends[0][1]) ||
    end <= event.created_at
  )
    return null;
  return {
    id: event.id,
    question: event.content,
    options,
    multiple: types[0]?.[1] === "multiplechoice",
    end,
  };
}
