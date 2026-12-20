import type { Event } from "nostr-tools";

const hex = /^[0-9a-f]{64}$/;

/** A direct reply has the same root and parent. A standalone note has neither. */
export function parseThread(tags: string[][]) {
  const refs = tags.filter(([name, id]) => name === "e" && hex.test(id));
  const root = refs.find((tag) => tag[3] === "root");
  const reply = refs.find((tag) => tag[3] === "reply");
  const rootId = root?.[1] ?? reply?.[1];
  if (rootId) {
    return { rootId, parentId: reply?.[1] ?? rootId };
  }

  // Older clients put mentions between the first and last unmarked references.
  const legacy = refs.filter((tag) => !tag[3]);
  if (!legacy.length) return null;
  return { rootId: legacy[0][1], parentId: legacy[legacy.length - 1][1] };
}

/** Build NIP-10 tags for a new kind 1 note answering parent. */
export function replyTags(parent: Pick<Event, "tags" | "id" | "pubkey">): string[][] {
  const thread = parseThread(parent.tags);
  const tags = thread
    ? [
        ["e", thread.rootId, "", "root"],
        ["e", parent.id, "", "reply", parent.pubkey],
      ]
    : [["e", parent.id, "", "root", parent.pubkey]];

  const people = new Set([parent.pubkey]);
  for (const [name, key] of parent.tags) {
    if (name === "p" && hex.test(key)) people.add(key);
  }
  for (const key of people) tags.push(["p", key]);
  return tags;
}

export type Row = {
  event: Event;
  depth: number;
  parent?: Event;
  missing?: boolean;
  /** The post has expired, and is only here to hold its replies. See hideExpired. */
  expired?: boolean;
};

/** Feed events arrive newest first. Keep roots in that order, but read replies oldest first. */
export function groupThreads(posts: Event[]): Row[][] {
  const byId = new Map(posts.map((post) => [post.id, post]));
  const children = new Map<string, Row[]>();
  const roots: Row[] = [];
  for (const event of byId.values()) {
    const ref = parseThread(event.tags);
    const parent = ref && byId.get(ref.parentId);
    // A tag filter or the feed limit may hide the parent. Keep the reply visible.
    const ancestor = parent ?? (ref && byId.get(ref.rootId));
    if (!ancestor) {
      roots.push({ event, depth: 0, missing: !!ref });
      continue;
    }
    const siblings = children.get(ancestor.id) ?? [];
    siblings.push({ event, depth: 0, parent: parent ?? undefined, missing: !parent });
    children.set(ancestor.id, siblings);
  }

  // A stack avoids recursion on long threads. Visit each id once even for cyclic input.
  const seen = new Set<string>();
  const threads: Row[][] = [];
  function collect(first: Row) {
    const rows: Row[] = [];
    const stack = [first];
    while (stack.length) {
      const row = stack.pop()!;
      if (seen.has(row.event.id)) continue;
      seen.add(row.event.id);
      rows.push(row);
      for (const child of children.get(row.event.id) ?? []) {
        stack.push({ ...child, depth: row.depth + 1 });
      }
    }
    threads.push(rows);
  }
  roots.forEach(collect);
  for (const event of byId.values()) {
    if (!seen.has(event.id)) collect({ event, depth: 0, missing: true });
  }
  return threads;
}
