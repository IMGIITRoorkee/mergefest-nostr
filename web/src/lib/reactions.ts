import type { Event, Filter, Relay } from "nostr-tools";

export const REACTION_KIND = 7;
export const REACTION_PAGE_LIMIT = 500;
export const MAX_REACTION_BATCH_IDS = 200;

const EOSE_TIMEOUT_MS = 60_000;
const LIVE_DEBOUNCE_MS = 75;
const LIVE_RETRY_MIN_MS = 250;
const LIVE_RETRY_MAX_MS = 5_000;

type HistoryJob = {
  ids: string[];
  until?: number;
};

type ActiveSub = {
  active: boolean;
  timer?: ReturnType<typeof setTimeout>;
  close: () => void;
};

export type ReactionManager = {
  sync: (allIds: readonly string[], visibleIds: readonly string[]) => void;
  close: () => void;
};

function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function chunkIds(ids: readonly string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

/**
 * Manages reaction (kind 7) subscriptions on a single relay connection with a
 * fixed budget of at most 2 open subscriptions:
 *  - live slot (max 1): stays open for the currently visible post IDs.
 *  - history slot (max 1): drains queued backfill and pagination batches and
 *    closes each subscription immediately after EOSE.
 */
export function createReactionManager(
  relay: Relay,
  onReaction: (event: Event) => void,
): ReactionManager {
  let closed = false;

  let liveHandle: ActiveSub | null = null;
  let liveIds = new Set<string>();
  let targetVisibleIds: string[] = [];
  let allPostIds: readonly string[] = [];
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = LIVE_RETRY_MIN_MS;

  let historyHandle: ActiveSub | null = null;
  const historyQueue: HistoryJob[] = [];
  const fetchedIds = new Set<string>();
  const queuedIds = new Set<string>();

  function closeHandle(handle: ActiveSub | null) {
    if (!handle) return;
    handle.active = false;
    if (handle.timer !== undefined) clearTimeout(handle.timer);
    handle.close();
  }

  function closeLive() {
    const handle = liveHandle;
    liveHandle = null;
    liveIds = new Set();
    closeHandle(handle);
  }

  function pumpHistory() {
    if (closed || historyHandle || debounceTimer !== undefined || !relay.connected) return;
    const job = historyQueue.shift();
    if (!job) return;
    const batch: Event[] = [];
    const filter: Filter =
      job.until === undefined
        ? { kinds: [REACTION_KIND], "#e": job.ids, limit: REACTION_PAGE_LIMIT }
        : { kinds: [REACTION_KIND], "#e": job.ids, until: job.until, limit: REACTION_PAGE_LIMIT };

    const handle: ActiveSub = {
      active: true,
      close: () => {},
    };
    historyHandle = handle;

    const finish = () => {
      if (!handle.active) return;
      closeHandle(handle);
      if (historyHandle === handle) historyHandle = null;
    };

    const fail = () => {
      if (!handle.active) return;
      finish();
      if (job.until === undefined) {
        for (const id of job.ids) queuedIds.delete(id);
      }
      pumpHistory();
    };

    handle.timer = setTimeout(fail, EOSE_TIMEOUT_MS);

    const sub = relay.subscribe([filter], {
      eoseTimeout: EOSE_TIMEOUT_MS + 1000,
      onevent(event) {
        if (!handle.active || event.kind !== REACTION_KIND) return;
        batch.push(event);
        onReaction(event);
      },
      oneose() {
        if (!handle.active || !relay.connected) return;
        finish();
        if (batch.length >= REACTION_PAGE_LIMIT) {
          const oldest = batch.reduce((min, e) => Math.min(min, e.created_at), Infinity);
          if (Number.isFinite(oldest)) {
            const nextUntil = job.until !== undefined && oldest >= job.until ? oldest - 1 : oldest;
            historyQueue.unshift({ ids: job.ids, until: nextUntil });
          } else if (job.until === undefined) {
            for (const id of job.ids) {
              queuedIds.delete(id);
              fetchedIds.add(id);
            }
          }
        } else {
          for (const id of job.ids) {
            queuedIds.delete(id);
            fetchedIds.add(id);
          }
        }
        pumpHistory();
      },
      onclose() {
        if (!handle.active) return;
        fail();
      },
    });
    if (!handle.active) {
      sub.close();
      return;
    }
    handle.close = () => sub.close();
  }

  function syncLive(ids: string[]) {
    if (ids.length === 0 || !relay.connected) {
      closeLive();
      return;
    }

    const allCovered =
      liveHandle !== null &&
      liveIds.size <= MAX_REACTION_BATCH_IDS &&
      ids.every((id) => liveIds.has(id));
    if (allCovered || retryTimer !== undefined) return;

    closeLive();

    let batch: Event[] | null = [];
    const handle: ActiveSub = {
      active: true,
      close: () => {},
    };
    liveHandle = handle;
    liveIds = new Set(ids);

    const sub = relay.subscribe(
      [{ kinds: [REACTION_KIND], "#e": ids, limit: REACTION_PAGE_LIMIT }],
      {
        eoseTimeout: EOSE_TIMEOUT_MS,
        onevent(event) {
          if (!handle.active || event.kind !== REACTION_KIND) return;
          batch?.push(event);
          onReaction(event);
        },
        oneose() {
          if (!handle.active || !relay.connected || !batch) return;
          retryDelay = LIVE_RETRY_MIN_MS;
          for (const id of ids) fetchedIds.add(id);
          const oldest =
            batch.length >= REACTION_PAGE_LIMIT
              ? batch.reduce((min, e) => Math.min(min, e.created_at), Infinity)
              : Infinity;
          batch = null;
          if (!Number.isFinite(oldest)) return;
          historyQueue.push({ ids, until: oldest });
          pumpHistory();
        },
        onclose() {
          if (!handle.active || liveHandle !== handle) return;
          handle.active = false;
          liveHandle = null;
          liveIds = new Set();
          if (!relay.connected || targetVisibleIds.length === 0) return;
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            if (debounceTimer === undefined && relay.connected) flush();
          }, retryDelay);
          retryDelay = Math.min(retryDelay * 2, LIVE_RETRY_MAX_MS);
        },
      },
    );
    if (!handle.active) {
      sub.close();
      return;
    }
    handle.close = () => sub.close();
  }

  function flush() {
    syncLive(targetVisibleIds);

    // The live REQ fetches the first page too. Keep pagination jobs for older reactions.
    for (let i = historyQueue.length - 1; i >= 0; i--) {
      const job = historyQueue[i];
      if (job.until !== undefined) continue;
      job.ids = job.ids.filter((id) => {
        if (!liveIds.has(id)) return true;
        queuedIds.delete(id);
        return false;
      });
      if (job.ids.length === 0) historyQueue.splice(i, 1);
    }

    const missing = uniqueIds(allPostIds).filter(
      (id) => !fetchedIds.has(id) && !queuedIds.has(id) && !liveIds.has(id),
    );
    for (const chunk of chunkIds(missing, MAX_REACTION_BATCH_IDS)) {
      for (const id of chunk) queuedIds.add(id);
      historyQueue.push({ ids: chunk });
    }
    pumpHistory();
  }

  return {
    sync(allIds, visibleIds) {
      if (closed) return;
      allPostIds = allIds;
      targetVisibleIds = uniqueIds(visibleIds).slice(0, MAX_REACTION_BATCH_IDS);
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined;
        flush();
      }, LIVE_DEBOUNCE_MS);
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(debounceTimer);
      clearTimeout(retryTimer);
      closeLive();
      const handle = historyHandle;
      historyHandle = null;
      closeHandle(handle);
      historyQueue.length = 0;
      fetchedIds.clear();
      queuedIds.clear();
    },
  };
}
