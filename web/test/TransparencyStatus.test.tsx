import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { finalizeEvent } from "nostr-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TransparencyStatus } from "../src/components/TransparencyStatus";

const event = {
  id: "event-id",
  pubkey: "33".repeat(32),
  created_at: 1_700_000_000,
  kind: 1,
  tags: [],
  content: "notice",
  sig: "44".repeat(64),
};

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

async function digest(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function proofEntry(moderation = false) {
  const entry = {
    event_id: event.id,
    event_commitment: moderation
      ? await digest(`moderation:${event.pubkey}:${event.id}:true:0`)
      : await digest(stable(event)),
    first_seen_at: 1_700_000_001,
    created_at: event.created_at,
    ...(moderation && { type: "moderation-hide", pubkey: event.pubkey, index: 0 }),
  };
  const leaf = await crypto.subtle.digest(
    "SHA-256",
    new Uint8Array([0, ...new TextEncoder().encode(stable(entry))]),
  );
  const root = Array.from(new Uint8Array(leaf), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  const timestamp = 1_700_000_002;
  const checkpoint = {
    tree_size: 1,
    root_hash: root,
    timestamp,
    event: finalizeEvent(
      {
        kind: 30078,
        created_at: timestamp,
        tags: [
          ["d", `chaupal-transparency-head:1:${root}`],
          ["t", "chaupal-transparency-head"],
        ],
        content: JSON.stringify({ version: 1, tree_size: 1, root_hash: root, timestamp }),
      },
      new Uint8Array(32).fill(1),
    ),
  };
  return { entry, root, checkpoint };
}

function treeHead(size: number, root: string, timestamp: number) {
  return {
    tree_size: size,
    root_hash: root,
    timestamp,
    event: finalizeEvent(
      {
        kind: 30078,
        created_at: timestamp,
        tags: [
          ["d", `chaupal-transparency-head:${size}:${root}`],
          ["t", "chaupal-transparency-head"],
        ],
        content: JSON.stringify({ version: 1, tree_size: size, root_hash: root, timestamp }),
      },
      new Uint8Array(32).fill(size + 1),
    ),
  };
}

describe("transparency status", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([
    ["pending", "Not in a signed log yet"],
    ["invalid", "The relay couldn't prove this post is in its log"],
    ["inconsistent", "The relay couldn't prove this post is in its log"],
    ["legacy", "Not in a signed log; published before logging began"],
  ])("renders the %s state explicitly", async (status, label) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => ({ status }) }));
    render(<TransparencyStatus eventId={event.id} createdAt={event.created_at} />);
    expect(await screen.findByText(label)).toBeInTheDocument();
  });

  it("shows inclusion only after accepting the proof and signed Nostr checkpoint", async () => {
    const { entry, root, checkpoint } = await proofEntry();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string | URL) => ({
        ok: true,
        json: async () =>
          String(url).includes("/api/transparency/head")
            ? checkpoint
            : { status: "included", entry, index: 0, tree_size: 1, root, proof: [], checkpoint },
      })),
    );
    render(<TransparencyStatus eventId={event.id} createdAt={event.created_at} event={event} />);
    const time = new Date(entry.first_seen_at * 1000)
      .toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      .toLowerCase();
    expect(await screen.findByText(`In the relay's public log since ${time}`)).toBeInTheDocument();
    await waitFor(() => {
      expect(
        JSON.parse(localStorage.getItem("chaupal:transparency:last-tree-head")!).root_hash,
      ).toBe(root);
    });
  });

  it("describes moderation as log evidence without saying it is verified", async () => {
    const { entry, root, checkpoint } = await proofEntry(true);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        json: async () => ({
          status: "included",
          entry,
          index: 0,
          tree_size: 1,
          root,
          proof: [],
          checkpoint,
        }),
      }),
    );
    render(<TransparencyStatus eventId={event.id} createdAt={event.created_at} />);
    expect(await screen.findByText(/In the relay's public log since/)).toBeInTheDocument();
    expect(screen.getByText(/Hide · admin key:/)).toBeInTheDocument();
    expect(screen.queryByText(/Verified/)).not.toBeInTheDocument();
  });

  it("warns when a new head does not extend the saved signed head", async () => {
    const saved = treeHead(1, "11".repeat(32), 1_700_000_002);
    const split = treeHead(2, "22".repeat(32), 1_700_000_003);
    localStorage.setItem("chaupal:transparency:last-tree-head", JSON.stringify(saved));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string | URL) => ({
        ok: true,
        json: async () =>
          String(url).includes("/api/transparency/head")
            ? { head: split, consistency_proof: [] }
            : { status: "unsupported" },
      })),
    );
    render(<TransparencyStatus eventId={event.id} createdAt={event.created_at} />);
    expect(
      await screen.findByText("The new tree head does not extend this browser's saved checkpoint."),
    ).toHaveAttribute("role", "alert");
    expect(JSON.parse(localStorage.getItem("chaupal:transparency:last-tree-head")!).root_hash).toBe(
      saved.root_hash,
    );
  });

  it("advances the browser checkpoint after a valid consistency proof", async () => {
    const oldLeaf = await crypto.subtle.digest(
      "SHA-256",
      new Uint8Array([0, ...new TextEncoder().encode("first leaf")]),
    );
    const oldRoot = Array.from(new Uint8Array(oldLeaf), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const nextLeaf = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new Uint8Array([0, ...new TextEncoder().encode("second leaf")]),
      ),
    );
    const newRootBytes = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new Uint8Array([1, ...new Uint8Array(oldLeaf), ...nextLeaf]),
      ),
    );
    const newRoot = Array.from(newRootBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const saved = treeHead(1, oldRoot, 1_700_000_002);
    const next = treeHead(2, newRoot, 1_700_000_003);
    const consistencyNode = Array.from(nextLeaf, (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
    localStorage.setItem("chaupal:transparency:last-tree-head", JSON.stringify(saved));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string | URL) => ({
        ok: true,
        json: async () =>
          String(url).includes("/api/transparency/head")
            ? { head: next, consistency_proof: [consistencyNode] }
            : { status: "unsupported" },
      })),
    );
    render(<TransparencyStatus eventId={event.id} createdAt={event.created_at} />);
    await waitFor(() => {
      expect(
        JSON.parse(localStorage.getItem("chaupal:transparency:last-tree-head")!).root_hash,
      ).toBe(newRoot);
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
