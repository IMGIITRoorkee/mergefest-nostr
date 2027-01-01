import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type Event,
  type Filter,
  type Relay,
} from "nostr-tools";
import { createWrap } from "nostr-tools/nip59";
import { v2 as nip44 } from "nostr-tools/nip44";
import { Messages } from "../src/components/Messages";
import {
  DM_KIND,
  dmReconnectSince,
  flushPendingWraps,
  GIFT_WRAP_KIND,
  groupConversations,
  loadPendingWraps,
  RECONNECT_LOOKBACK_SECONDS,
  SEAL_KIND,
  sendDirectMessage,
  unwrapDirectMessage,
  wrapDirectMessage,
} from "../src/lib/dm";

function makeFakeDmRelay(options?: { failOnCall?: number }) {
  const stored: Event[] = [];
  const subs = new Set<{ filters: Filter[]; onevent?: (ev: Event) => void }>();
  let publishCount = 0;

  function matches(ev: Event, filters: Filter[]): boolean {
    return filters.some((f) => {
      if (f.kinds && !f.kinds.includes(ev.kind)) return false;
      if (f["#p"]) {
        const pValues = ev.tags.filter((t) => t[0] === "p").map((t) => t[1]);
        if (!f["#p"].some((p) => pValues.includes(p))) return false;
      }
      if (typeof f.since === "number" && ev.created_at < f.since) return false;
      return true;
    });
  }

  const relay = {
    url: "ws://localhost:8000",
    connected: true,
    subscribe(filters: Filter[], params: { onevent?: (ev: Event) => void }) {
      const entry = { filters, onevent: params.onevent };
      subs.add(entry);
      for (const ev of stored) {
        if (matches(ev, filters)) params.onevent?.(ev);
      }
      return {
        close() {
          subs.delete(entry);
        },
      };
    },
    async publish(ev: Event) {
      publishCount += 1;
      if (options?.failOnCall && publishCount === options.failOnCall) {
        throw new Error("connection dropped");
      }
      stored.push(ev);
      for (const sub of subs) {
        if (matches(ev, sub.filters)) sub.onevent?.(ev);
      }
      return "";
    },
  } as unknown as Relay;

  return { relay, stored };
}

describe("NIP-17 private messages", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("wraps and unwraps a DM between Alice and Bob, while Charlie cannot read it", () => {
    const aliceSk = generateSecretKey();
    const alicePk = getPublicKey(aliceSk);
    const bobSk = generateSecretKey();
    const bobPk = getPublicKey(bobSk);
    const charlieSk = generateSecretKey();
    const charliePk = getPublicKey(charlieSk);

    const wraps = wrapDirectMessage(aliceSk, bobPk, "Meet at the library at 5", 1_700_000_100);
    expect(wraps).toHaveLength(2);
    for (const w of wraps) {
      expect(w.kind).toBe(GIFT_WRAP_KIND);
      // Outer pubkey is ephemeral, never Alice's real pubkey.
      expect(w.pubkey).not.toBe(alicePk);
      expect(w.content).not.toContain("Meet at the library");
    }

    const bobWrap = wraps.find((w) => w.tags.some((t) => t[0] === "p" && t[1] === bobPk))!;
    const aliceWrap = wraps.find((w) => w.tags.some((t) => t[0] === "p" && t[1] === alicePk))!;

    const bobMsg = unwrapDirectMessage(bobWrap, bobSk, bobPk);
    expect(bobMsg).not.toBeNull();
    expect(bobMsg!.sender).toBe(alicePk);
    expect(bobMsg!.peer).toBe(alicePk);
    expect(bobMsg!.content).toBe("Meet at the library at 5");
    expect(bobMsg!.createdAt).toBe(1_700_000_100);

    const aliceCopy = unwrapDirectMessage(aliceWrap, aliceSk, alicePk);
    expect(aliceCopy).not.toBeNull();
    expect(aliceCopy!.sender).toBe(alicePk);
    expect(aliceCopy!.peer).toBe(bobPk);
    expect(aliceCopy!.id).toBe(bobMsg!.id);

    // Third party Charlie cannot unwrap either copy.
    expect(unwrapDirectMessage(bobWrap, charlieSk, charliePk)).toBeNull();
    expect(unwrapDirectMessage(aliceWrap, charlieSk, charliePk)).toBeNull();
    expect(unwrapDirectMessage(bobWrap, charlieSk, bobPk)).toBeNull();
  });

  it("rejects a gift wrap where seal.pubkey does not match rumor.pubkey (spoofed sender)", () => {
    const attackerSk = generateSecretKey();
    const victimPk = getPublicKey(generateSecretKey());
    const bobSk = generateSecretKey();
    const bobPk = getPublicKey(bobSk);

    const spoofedRumor = {
      id: "a".repeat(64),
      pubkey: victimPk,
      created_at: 1_700_000_200,
      kind: DM_KIND,
      tags: [["p", bobPk]],
      content: "I am definitely the victim",
    };
    const sealConv = nip44.utils.getConversationKey(attackerSk, bobPk);
    const seal = finalizeEvent(
      {
        kind: SEAL_KIND,
        created_at: 1_700_000_200,
        tags: [],
        content: nip44.encrypt(JSON.stringify(spoofedRumor), sealConv),
      },
      attackerSk,
    );
    const forgedWrap = createWrap(seal, bobPk) as Event;

    expect(unwrapDirectMessage(forgedWrap, bobSk, bobPk)).toBeNull();
  });

  it("sorts messages by inner rumor created_at and splits first-time/non-member DMs into requests", () => {
    const bobPk = getPublicKey(generateSecretKey());
    const alicePk = getPublicKey(generateSecretKey());
    const outsiderPk = getPublicKey(generateSecretKey());

    const handles = new Map<string, string>([
      [bobPk, "bob"],
      [alicePk, "alice"],
    ]);

    const { inbox, requests } = groupConversations(
      [
        {
          id: "m2",
          wrapId: "w2",
          sender: alicePk,
          recipient: bobPk,
          peer: alicePk,
          content: "Second message",
          createdAt: 200,
        },
        {
          id: "m1",
          wrapId: "w1",
          sender: alicePk,
          recipient: bobPk,
          peer: alicePk,
          content: "First message",
          createdAt: 100,
        },
        {
          id: "m3",
          wrapId: "w3",
          sender: outsiderPk,
          recipient: bobPk,
          peer: outsiderPk,
          content: "Hello from outside",
          createdAt: 150,
        },
      ],
      bobPk,
      handles,
      [alicePk],
      new Map(),
      new Set(),
    );

    expect(inbox).toHaveLength(1);
    expect(inbox[0].peer).toBe(alicePk);
    expect(inbox[0].messages.map((m) => m.content)).toEqual(["First message", "Second message"]);
    expect(inbox[0].isVerifiedMember).toBe(true);

    expect(requests).toHaveLength(1);
    expect(requests[0].peer).toBe(outsiderPk);
    expect(requests[0].isRequest).toBe(true);
    expect(requests[0].isVerifiedMember).toBe(false);
  });

  it("keeps unsent wraps in localStorage on mid-send drop and flushes them on reconnect", async () => {
    const aliceSk = generateSecretKey();
    const alicePk = getPublicKey(aliceSk);
    const bobPk = getPublicKey(generateSecretKey());

    const failing = makeFakeDmRelay({ failOnCall: 2 });
    await expect(
      sendDirectMessage(
        failing.relay,
        aliceSk,
        alicePk,
        bobPk,
        "Don't lose my copy",
        1_700_000_500,
      ),
    ).rejects.toThrow("connection dropped");

    // 1 wrap published, 1 still queued in localStorage.
    expect(failing.stored).toHaveLength(1);
    expect(loadPendingWraps(alicePk)).toHaveLength(1);

    // Reconnect and flush.
    const recovered = makeFakeDmRelay();
    const flushed = await flushPendingWraps(recovered.relay, alicePk);
    expect(flushed).toBe(1);
    expect(loadPendingWraps(alicePk)).toHaveLength(0);
    expect(recovered.stored).toHaveLength(1);
  });

  it("computes reconnect `since` at least 2 days back to catch backdated gift wraps", () => {
    const disconnectedAt = 1_700_500_000;
    const since = dmReconnectSince(disconnectedAt);
    expect(disconnectedAt - since).toBe(RECONNECT_LOOKBACK_SECONDS);
    expect(disconnectedAt - since).toBeGreaterThanOrEqual(2 * 86_400);
  });

  it("lets Alice and Bob message in Messages UI while Charlie sees nothing", async () => {
    const user = userEvent.setup();
    const aliceSk = generateSecretKey();
    const alicePk = getPublicKey(aliceSk);
    const bobSk = generateSecretKey();
    const bobPk = getPublicKey(bobSk);
    const charlieSk = generateSecretKey();
    const charliePk = getPublicKey(charlieSk);

    const handles = new Map<string, string>([
      [alicePk, "alice"],
      [bobPk, "bob"],
      [charliePk, "charlie"],
    ]);
    const { relay } = makeFakeDmRelay();

    // Alice sends a DM to @bob.
    const aliceView = render(
      <Messages
        relay={relay}
        secretKey={aliceSk}
        pubkey={alicePk}
        connected={true}
        handles={handles}
        follows={[bobPk]}
      />,
    );

    await user.type(screen.getByLabelText("Start conversation with"), "@bob");
    await user.click(screen.getByRole("button", { name: "Start" }));
    await user.type(screen.getByLabelText("Private message"), "Secret robotics notes");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(
      await within(screen.getByRole("log", { name: "Message history" })).findByText(
        "Secret robotics notes",
      ),
    ).toBeInTheDocument();
    aliceView.unmount();

    // Bob opens Messages and sees Alice's DM in Message requests (since Bob doesn't follow Alice yet),
    // opens it, and accepts the request into the main inbox.
    const bobView = render(
      <Messages
        relay={relay}
        secretKey={bobSk}
        pubkey={bobPk}
        connected={true}
        handles={handles}
        follows={[]}
      />,
    );

    const reqToggle = await screen.findByRole("button", { name: /Message requests \(1\)/i });
    await user.click(reqToggle);
    await user.click(screen.getByRole("button", { name: /@alice/i }));
    expect(
      await within(screen.getByRole("log", { name: "Message history" })).findByText(
        "Secret robotics notes",
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Accept request" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Message requests/i })).not.toBeInTheDocument();
    });
    bobView.unmount();

    // Charlie opens Messages and sees no conversations and no leaked plaintext.
    render(
      <Messages
        relay={relay}
        secretKey={charlieSk}
        pubkey={charliePk}
        connected={true}
        handles={handles}
        follows={[alicePk, bobPk]}
      />,
    );
    expect(screen.getByText("No conversations yet.")).toBeInTheDocument();
    expect(screen.queryByText("Secret robotics notes")).not.toBeInTheDocument();
  });
});
