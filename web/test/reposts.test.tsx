import { describe, expect, it } from "vitest";
import { finalizeEvent } from "nostr-tools";
import { removeDeleted, signDeletion } from "../src/lib/deletions";
import { newSecretKey } from "../src/lib/keys";
import { buildRepost, embeddedOriginal, mergeReposts } from "../src/lib/reposts";

const author = newSecretKey();
const meera = newSecretKey();
const original = finalizeEvent(
  { kind: 1, created_at: 1765000000, tags: [], content: "Exam moved" },
  author,
);
const good = buildRepost(original, "ws://relay.test", meera, 1765000100);

function withContent(content: string) {
  return finalizeEvent({ kind: 6, created_at: 1765000100, tags: good.tags, content }, meera);
}

describe("reposts", () => {
  it("shows a good repost once, with who reposted it", () => {
    const { posts, repostedBy } = mergeReposts([good, original]);
    expect(posts.map((p) => p.id)).toEqual([original.id]);
    expect(repostedBy.get(original.id)).toEqual([good.pubkey]);
  });

  it("doesn't move a post up when the same member reposts it again", () => {
    const newer = finalizeEvent(
      { kind: 1, created_at: 1765000200, tags: [], content: "Mess closed" },
      author,
    );
    const again = buildRepost(original, "ws://relay.test", meera, 1765000300);
    const { posts } = mergeReposts([again, newer, good, original]);
    expect(posts.map((p) => p.id)).toEqual([newer.id, original.id]);
  });

  it("rejects forged content", () => {
    const forged = withContent(JSON.stringify({ ...original, content: "Fake notice" }));
    expect(embeddedOriginal(forged)).toBeNull();
    expect(mergeReposts([forged]).posts).toEqual([]);
  });

  it("uses the fetched original when content is empty", () => {
    const empty = withContent("");
    const fetched = new Map([[original.id, original]]);
    expect(mergeReposts([empty], fetched).posts).toEqual([original]);
  });

  it("shows nothing when the original is hidden", () => {
    expect(mergeReposts([withContent("")]).posts).toEqual([]);
  });

  it("reposts the original when reposting a repost", () => {
    const again = buildRepost(good, "ws://relay.test", author);
    expect(again.tags[0][1]).toBe(original.id);
  });

  it("removes reposts of a post its author deleted", () => {
    const deletion = signDeletion(original, author);
    expect(removeDeleted([good, original], deletion)).toEqual([]);
    expect(removeDeleted([withContent("")], deletion)).toEqual([]);
  });

  it("keeps reposts when someone else asks for the deletion", () => {
    expect(removeDeleted([good], signDeletion(original, meera))).toEqual([good]);
  });
});
