import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TransparencyStatus } from "../src/components/TransparencyStatus";

describe("transparency status", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([
    ["pending", "Awaiting signed log checkpoint"],
    ["invalid", "Log proof could not be verified"],
    ["inconsistent", "Relay log history is inconsistent"],
    ["legacy", "Published before transparency logging began"],
    ["deleted", "Removed by author's NIP-09 deletion"],
  ])("renders the %s state explicitly", async (status, label) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => ({ status }) }));
    render(<TransparencyStatus eventId="event-id" createdAt={1_700_000_000} />);
    expect(await screen.findByText(label)).toBeInTheDocument();
  });

  it("shows both timestamps and the discrepancy warning", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        json: async () => ({
          status: "invalid",
          timestamp_discrepancy: true,
          entry: { created_at: 1_700_000_000, first_seen_at: 1_700_000_600 },
        }),
      }),
    );
    render(<TransparencyStatus eventId="event-id" createdAt={1_700_000_000} />);
    expect(
      await screen.findByText("Author timestamp differs from relay's first-seen time"),
    ).toBeInTheDocument();
    expect(screen.getByText(/Author timestamp:/)).toBeInTheDocument();
    expect(screen.getByText(/Relay first seen:/)).toBeInTheDocument();
  });

  it("shows inclusion only after the browser accepts the proof and checkpoint", async () => {
    const root = "aa".repeat(32);
    vi.stubGlobal("crypto", {
      subtle: {
        digest: vi.fn().mockResolvedValue(new Uint8Array(32).fill(0xaa).buffer),
        importKey: vi.fn().mockResolvedValue({}),
        verify: vi.fn().mockResolvedValue(true),
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        json: async () => ({
          status: "included",
          entry: {
            event_id: "event-id",
            event_commitment: root,
            first_seen_at: 1_700_000_001,
            created_at: 1_700_000_000,
          },
          index: 0,
          tree_size: 1,
          root,
          proof: [],
          checkpoint: {
            tree_size: 1,
            root_hash: root,
            timestamp: 1_700_000_002,
            key_id: "aa".repeat(32),
            public_key: "11".repeat(32),
            signature: "22".repeat(64),
          },
        }),
      }),
    );
    render(
      <TransparencyStatus
        eventId="event-id"
        createdAt={1_700_000_000}
        event={{
          id: "event-id",
          pubkey: "33".repeat(32),
          created_at: 1_700_000_000,
          kind: 1,
          tags: [],
          content: "notice",
          sig: "44".repeat(64),
        }}
      />,
    );
    expect(await screen.findByText("Included in relay's public log")).toBeInTheDocument();
    expect(screen.getByText(/Signed checkpoint:/)).toBeInTheDocument();
  });

  it("distinguishes and verifies a moderation reason in an included log entry", async () => {
    const root = "aa".repeat(32);
    vi.stubGlobal("crypto", {
      subtle: {
        digest: vi.fn().mockResolvedValue(new Uint8Array(32).fill(0xaa).buffer),
        importKey: vi.fn().mockResolvedValue({}),
        verify: vi.fn().mockResolvedValue(true),
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        json: async () => ({
          status: "included",
          entry: {
            event_id: "event-id",
            event_commitment: root,
            first_seen_at: 1_700_000_001,
            created_at: 1_700_000_000,
            type: "moderation-hide",
            reason: "harassment",
            pubkey: "33".repeat(32),
            index: 0,
          },
          index: 0,
          tree_size: 1,
          root,
          proof: [],
          checkpoint: {
            tree_size: 1,
            root_hash: root,
            timestamp: 1_700_000_002,
            key_id: "aa".repeat(32),
            public_key: "11".repeat(32),
            signature: "22".repeat(64),
          },
        }),
      }),
    );
    render(
      <TransparencyStatus
        eventId="event-id"
        createdAt={1_700_000_000}
        event={{
          id: "event-id",
          pubkey: "33".repeat(32),
          created_at: 1_700_000_000,
          kind: 1,
          tags: [],
          content: "notice",
          sig: "44".repeat(64),
        }}
      />,
    );
    expect(
      await screen.findByText("Moderation decision included in relay's public log"),
    ).toBeInTheDocument();
    expect(screen.getByText(/reason: harassment/)).toBeInTheDocument();
  });

  it("rejects a checkpoint key id that does not fingerprint its public key", async () => {
    const root = "aa".repeat(32);
    vi.stubGlobal("crypto", {
      subtle: {
        digest: vi.fn().mockResolvedValue(new Uint8Array(32).fill(0xaa).buffer),
        importKey: vi.fn(),
        verify: vi.fn(),
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        json: async () => ({
          status: "included",
          entry: {
            event_id: "event-id",
            event_commitment: root,
            first_seen_at: 1_700_000_001,
            created_at: 1_700_000_000,
          },
          index: 0,
          tree_size: 1,
          root,
          proof: [],
          checkpoint: {
            tree_size: 1,
            root_hash: root,
            timestamp: 1_700_000_002,
            key_id: "bb".repeat(32),
            public_key: "11".repeat(32),
            signature: "22".repeat(64),
          },
        }),
      }),
    );
    render(
      <TransparencyStatus
        eventId="event-id"
        createdAt={1_700_000_000}
        event={{
          id: "event-id",
          pubkey: "33".repeat(32),
          created_at: 1_700_000_000,
          kind: 1,
          tags: [],
          content: "notice",
          sig: "44".repeat(64),
        }}
      />,
    );
    expect(await screen.findByText("Log proof could not be verified")).toBeInTheDocument();
  });
});
