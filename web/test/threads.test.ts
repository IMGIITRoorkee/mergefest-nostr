import { describe, expect, it } from "vitest";
import type { Event } from "nostr-tools";
import { groupThreads, parseThread, replyTags } from "../src/lib/threads";

const a = "a".repeat(64);
const b = "b".repeat(64);
const c = "c".repeat(64);
const alice = "1".repeat(64);
const bob = "2".repeat(64);

describe("parseThread", () => {
  it("ignores quotes, marked mentions and invalid references", () => {
    expect(
      parseThread([["q", a], ["e", b, "", "mention"], ["e"], ["e", "x".repeat(64), "", "root"]]),
    ).toBeNull();
  });

  it("prefers markers regardless of order or other references", () => {
    expect(
      parseThread([
        ["e", b, "", "reply"],
        ["e", a, "", "root"],
        ["e", c],
      ]),
    ).toEqual({ rootId: a, parentId: b });
  });

  it("uses a lone reply as the only known ancestor", () => {
    expect(parseThread([["e", b, "", "reply"]])).toEqual({ rootId: b, parentId: b });
  });

  it("reads a single positional reference as a direct reply", () => {
    expect(parseThread([["e", a]])).toEqual({ rootId: a, parentId: a });
  });

  it("uses the first and last positional references, skipping intermediate mentions", () => {
    expect(
      parseThread([
        ["e", a, "wss://example.org"],
        ["e", c],
        ["p", alice],
        ["e", b],
      ]),
    ).toEqual({ rootId: a, parentId: b });
  });
});

describe("replyTags", () => {
  const direct = replyTags({ id: a, pubkey: alice, tags: [] });

  it("marks only the root for a direct reply", () => {
    expect(direct).toEqual([
      ["e", a, "", "root", alice],
      ["p", alice],
    ]);
    expect(parseThread(direct)).toEqual({ rootId: a, parentId: a });
  });

  it("keeps the original root while the immediate parent changes", () => {
    const nested = replyTags({ id: b, pubkey: bob, tags: direct });
    expect(nested).toEqual([
      ["e", a, "", "root"],
      ["e", b, "", "reply", bob],
      ["p", bob],
      ["p", alice],
    ]);
    expect(parseThread(replyTags({ id: c, pubkey: alice, tags: nested }))).toEqual({
      rootId: a,
      parentId: c,
    });
  });

  it("answers legacy notes with marked tags and unique valid participants", () => {
    const tags = [
      ["e", a],
      ["e", b],
      ["p", alice],
      ["p", bob],
      ["p", alice],
      ["p", "bad"],
      ["t", "news"],
    ];
    expect(replyTags({ id: c, pubkey: bob, tags })).toEqual([
      ["e", a, "", "root"],
      ["e", c, "", "reply", bob],
      ["p", bob],
      ["p", alice],
    ]);
  });
});

describe("groupThreads", () => {
  function note(id: string, ...ids: string[]): Event {
    return {
      id,
      kind: 1,
      content: id,
      pubkey: alice,
      sig: "",
      created_at: 0,
      tags: ids.map((ref) => ["e", ref]),
    };
  }
  it("keeps roots newest first, with older siblings first and descendants under their parent", () => {
    const newer = note("d".repeat(64));
    const child = note(b, a);
    const nested = note("e".repeat(64), a, b);
    const groups = groupThreads([newer, nested, note(c, a), child, child, note(a)]);
    expect(groups.map((rows) => rows.map((row) => [row.event.id, row.depth]))).toEqual([
      [[newer.id, 0]],
      [
        [a, 0],
        [b, 1],
        [nested.id, 2],
        [c, 1],
      ],
    ]);
  });
  it("keeps an orphan visible, then attaches it to the root until its parent arrives", () => {
    const orphan = note(c, a, b);
    expect(groupThreads([orphan])[0][0].missing).toBe(true);
    expect(groupThreads([orphan, note(a)])[0][1]).toMatchObject({ depth: 1, missing: true });
    expect(groupThreads([orphan, note(b, a), note(a)])[0][2].parent?.id).toBe(b);
  });
  it("shows each post once even for cyclic or self references", () => {
    expect(
      groupThreads([note(a, b), note(b, a), note(c, c)])
        .flat()
        .map((row) => row.event.id)
        .sort(),
    ).toEqual([a, b, c]);
  });
});
