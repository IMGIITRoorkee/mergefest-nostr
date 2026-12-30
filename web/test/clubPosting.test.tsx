import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type Event,
  type Filter,
  type Relay,
} from "nostr-tools";
import { v2 as nip44 } from "nostr-tools/nip44";
import { Composer } from "../src/components/Composer";
import { Post } from "../src/components/Post";
import { RolesContext } from "../src/components/RoleBadge";
import { ClubMembersPanel } from "../src/components/ClubMembersPanel";
import {
  fetchMyClubs,
  NIP46_KIND,
  signAndPublishAsClub,
  type ClubMember,
} from "../src/lib/clubSigner";
import { shortKey } from "../src/lib/keys";

function makeFakeSignerRelay(onRequest?: (req: Event, emit: (ev: Event) => void) => void) {
  const listeners = new Set<(ev: Event) => void>();
  const published: Event[] = [];
  const emit = (ev: Event) => {
    for (const cb of [...listeners]) cb(ev);
  };
  const relay = {
    url: "ws://localhost:8000/ws",
    connected: true,
    subscribe(_filters: Filter[], params: { onevent?: (ev: Event) => void }) {
      const cb = params.onevent;
      if (cb) listeners.add(cb);
      return {
        close() {
          if (cb) listeners.delete(cb);
        },
      };
    },
    async publish(ev: Event) {
      published.push(ev);
      if (onRequest) onRequest(ev, emit);
      return "";
    },
  } as unknown as Relay;
  return { relay, published };
}

describe("club posting via NIP-46 remote signer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("posts as a club without exposing the club secret key and stamps posted-by", async () => {
    const user = userEvent.setup();
    const clubSk = generateSecretKey();
    const clubPk = getPublicKey(clubSk);
    const memberSk = generateSecretKey();
    const memberPk = getPublicKey(memberSk);

    let signedByClub: Event | null = null;
    const { relay, published } = makeFakeSignerRelay((req, emit) => {
      if (req.kind !== NIP46_KIND) return;
      const conv = nip44.utils.getConversationKey(clubSk, req.pubkey);
      const rpc = JSON.parse(nip44.decrypt(req.content, conv)) as {
        id: string;
        method: string;
        params: string[];
      };
      expect(rpc.method).toBe("sign_event");
      const tpl = JSON.parse(rpc.params[0]) as {
        kind: number;
        created_at: number;
        tags: string[][];
        content: string;
      };
      signedByClub = finalizeEvent(
        {
          kind: tpl.kind,
          created_at: tpl.created_at,
          tags: [...tpl.tags, ["posted-by", req.pubkey]],
          content: tpl.content,
        },
        clubSk,
      );
      const replyContent = nip44.encrypt(
        JSON.stringify({ id: rpc.id, result: JSON.stringify(signedByClub) }),
        conv,
      );
      const reply = finalizeEvent(
        {
          kind: NIP46_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [["p", req.pubkey]],
          content: replyContent,
        },
        clubSk,
      );
      queueMicrotask(() => emit(reply));
    });

    render(
      <Composer
        relay={relay}
        secretKey={memberSk}
        connected={true}
        myHandle="meera"
        clubs={[{ pubkey: clubPk, name: "Robotics Club", role: "member" }]}
      />,
    );

    const select = screen.getByLabelText("Post as");
    await user.selectOptions(select, clubPk);

    const box = screen.getByLabelText("New post");
    await user.type(box, "Lab opens at 6 pm");
    await user.click(screen.getByRole("button", { name: "Post" }));

    await waitFor(() => {
      expect(box).toHaveValue("");
    });

    expect(published).toHaveLength(1);
    expect(published[0].kind).toBe(NIP46_KIND);
    expect(published[0].pubkey).toBe(memberPk);
    expect(signedByClub).not.toBeNull();
    expect(signedByClub!.pubkey).toBe(clubPk);
    expect(signedByClub!.content).toBe("Lab opens at 6 pm");
    expect(signedByClub!.tags).toContainEqual(["posted-by", memberPk]);
  });

  it("keeps the draft and shows an error when the club signer refuses", async () => {
    const user = userEvent.setup();
    const clubSk = generateSecretKey();
    const clubPk = getPublicKey(clubSk);
    const memberSk = generateSecretKey();

    const { relay } = makeFakeSignerRelay((req, emit) => {
      const conv = nip44.utils.getConversationKey(clubSk, req.pubkey);
      const rpc = JSON.parse(nip44.decrypt(req.content, conv)) as { id: string };
      const reply = finalizeEvent(
        {
          kind: NIP46_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [["p", req.pubkey]],
          content: nip44.encrypt(
            JSON.stringify({ id: rpc.id, error: "relay refused: rate-limited" }),
            conv,
          ),
        },
        clubSk,
      );
      queueMicrotask(() => emit(reply));
    });

    render(
      <Composer
        relay={relay}
        secretKey={memberSk}
        connected={true}
        clubs={[{ pubkey: clubPk, name: "Robotics Club", role: "member" }]}
      />,
    );

    await user.selectOptions(screen.getByLabelText("Post as"), clubPk);
    const box = screen.getByLabelText("New post");
    await user.type(box, "Draft that should stay");
    await user.click(screen.getByRole("button", { name: "Post" }));

    expect(await screen.findByText(/relay refused: rate-limited/i)).toBeInTheDocument();
    expect(box).toHaveValue("Draft that should stay");
  });

  it("times out cleanly when a removed member gets no reply from the signer", async () => {
    const clubPk = getPublicKey(generateSecretKey());
    const memberSk = generateSecretKey();
    const { relay } = makeFakeSignerRelay(); // silently drops requests

    await expect(
      signAndPublishAsClub(
        relay,
        memberSk,
        clubPk,
        { kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: "Hi" },
        30,
      ),
    ).rejects.toThrow(/No reply from the club signer/i);
  });

  it("displays posted by @handle (or shortKey fallback) only on club posts", () => {
    const clubSk = generateSecretKey();
    const clubPk = getPublicKey(clubSk);
    const studentSk = generateSecretKey();
    const studentPk = getPublicKey(studentSk);
    const memberPk = getPublicKey(generateSecretKey());
    const clubEvent = finalizeEvent(
      {
        kind: 1,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["posted-by", memberPk]],
        content: "Club announcement",
      },
      clubSk,
    );
    const roles = new Map<string, "student" | "club" | "bhawan" | "department">([
      [clubPk, "club"],
      [studentPk, "student"],
    ]);

    const { rerender } = render(
      <RolesContext.Provider value={roles}>
        <Post event={clubEvent} handle="robotics" postedByHandle="meera" />
      </RolesContext.Provider>,
    );
    expect(screen.getByText("posted by @meera")).toBeInTheDocument();

    rerender(
      <RolesContext.Provider value={roles}>
        <Post event={clubEvent} handle="robotics" />
      </RolesContext.Provider>,
    );
    expect(screen.getByText(`posted by ${shortKey(memberPk)}`)).toBeInTheDocument();

    // A student tagging their own post with someone else's key must not show "posted by".
    const spoofedEvent = finalizeEvent(
      {
        kind: 1,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["posted-by", memberPk]],
        content: "Spoofed attribution",
      },
      studentSk,
    );
    rerender(
      <RolesContext.Provider value={roles}>
        <Post event={spoofedEvent} handle="alice" postedByHandle="meera" />
      </RolesContext.Provider>,
    );
    expect(screen.queryByText(/posted by/i)).not.toBeInTheDocument();
  });

  it("falls back to an empty list if the optional signer service is unavailable", async () => {
    const memberSk = generateSecretKey();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
    const clubs = await fetchMyClubs(memberSk);
    expect(clubs).toEqual([]);
  });

  it("lets a club admin add by @handle and remove a member", async () => {
    const user = userEvent.setup();
    const adminSk = generateSecretKey();
    const adminPk = getPublicKey(adminSk);
    const priyaPk = getPublicKey(generateSecretKey());
    const clubPk = getPublicKey(generateSecretKey());

    let members: ClubMember[] = [
      { pubkey: adminPk, role: "admin", added_at: 1700000000, added_by: adminPk },
    ];

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
      expect(auth.startsWith("Nostr ")).toBe(true);

      if (url === `/api/clubs/${clubPk}/members` && method === "GET") {
        return new Response(JSON.stringify({ members }), { status: 200 });
      }
      if (url === `/api/clubs/${clubPk}/members` && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { pubkey: string; role: "member" | "admin" };
        const added: ClubMember = {
          pubkey: body.pubkey,
          role: body.role,
          added_at: 1700000010,
          added_by: adminPk,
        };
        members = [...members, added];
        return new Response(JSON.stringify(added), { status: 201 });
      }
      if (url === `/api/clubs/${clubPk}/members/${priyaPk}` && method === "DELETE") {
        members = members.filter((m) => m.pubkey !== priyaPk);
        return new Response(JSON.stringify({ removed: priyaPk }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const handles = new Map<string, string>([
      [adminPk, "kartik"],
      [priyaPk, "priya"],
    ]);

    render(
      <ClubMembersPanel
        secretKey={adminSk}
        myPubkey={adminPk}
        clubs={[{ pubkey: clubPk, name: "Robotics Club", role: "admin" }]}
        handles={handles}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByText("@kartik")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Member handle or pubkey"), "@priya");
    await user.click(screen.getByRole("button", { name: "Add member" }));

    expect(await screen.findByText("@priya")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => {
      expect(screen.queryByText("@priya")).not.toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalled();
  });
});
