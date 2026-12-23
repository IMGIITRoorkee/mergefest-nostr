import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { generateSecretKey, getPublicKey, nip19, Relay } from "nostr-tools";
import { newSecretKey, publicKeyOf } from "../src/lib/keys";
import { Join } from "../src/components/Join";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup(options: { rejectKey?: boolean; rejectProfile?: boolean; member?: boolean } = {}) {
  const secretKey = generateSecretKey();
  const pubkey = getPublicKey(secretKey);
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("nostr.json"))
      return Response.json({ names: options.member ? { member: pubkey } : {} });
    if (url.includes("/api/join")) return new Response(null, { status: 201 });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  window.nostr = {
    getPublicKey: options.rejectKey
      ? vi.fn().mockRejectedValue(new Error("User rejected"))
      : vi.fn().mockResolvedValue(pubkey),
    signEvent: vi.fn(async (event) => {
      if (options.rejectProfile && event.kind === 0) throw new Error("User rejected");
      const { finalizeEvent } = await import("nostr-tools");
      return finalizeEvent(event, secretKey);
    }),
  };
  return { fetchMock, relay: new Relay("ws://localhost:8000"), onReady: vi.fn() };
}

async function openExtension() {
  fireEvent.click(screen.getByRole("button", { name: "Use a browser extension" }));
  await screen.findByRole("heading", { name: "Use a browser extension" });
}

describe("Join with extension", () => {
  it("signs in an existing member without joining", async () => {
    const { fetchMock, relay, onReady } = setup({ member: true });
    render(<Join relay={relay} onReady={onReady} />);
    await openExtension();
    fireEvent.click(screen.getByRole("button", { name: "Continue with extension" }));
    await waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    expect(onReady.mock.calls[0][0].kind).toBe("extension");
    expect(onReady.mock.calls[0]).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/join"))).toBe(false);
  });

  it("continues after an optional profile signature is rejected", async () => {
    const { fetchMock, relay, onReady } = setup({ rejectProfile: true });
    vi.spyOn(relay, "publish").mockResolvedValue("");
    render(<Join relay={relay} onReady={onReady} />);
    await openExtension();
    fireEvent.change(screen.getByLabelText("Handle (only needed the first time)"), {
      target: { value: "newmember" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue with extension" }));
    await waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/join"))).toBe(true);
    expect(screen.queryByText("User rejected")).not.toBeInTheDocument();
  });

  it("shows a getPublicKey rejection without joining", async () => {
    const { fetchMock, relay, onReady } = setup({ rejectKey: true });
    render(<Join relay={relay} onReady={onReady} />);
    await openExtension();
    fireEvent.click(screen.getByRole("button", { name: "Continue with extension" }));
    expect(await screen.findByText("User rejected")).toBeInTheDocument();
    expect(onReady).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/join"))).toBe(false);
  });

  it("requires a handle for a new member", async () => {
    const { fetchMock, relay, onReady } = setup();
    render(<Join relay={relay} onReady={onReady} />);
    await openExtension();
    fireEvent.click(screen.getByRole("button", { name: "Continue with extension" }));
    expect(await screen.findByText("Pick a handle to join.")).toBeInTheDocument();
    expect(onReady).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/join"))).toBe(false);
  });
});

describe("Join with sign-in", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url === "/api/auth/status" ? { sign_in_required: true, signed_in: false } : {}),
    );
  });

  it("links to the institute sign-in when the server requires it", async () => {
    render(<Join relay={null} onReady={() => {}} />);
    const link = await screen.findByRole("link", { name: "Sign in with your institute account" });
    expect(link).toHaveAttribute("href", "/api/auth/login");
  });

  it("doesn't show the link when joining is open", async () => {
    const fetchStatus = vi.fn(async () => Response.json({ sign_in_required: false }));
    vi.stubGlobal("fetch", fetchStatus);
    render(<Join relay={null} onReady={() => {}} />);
    await act(async () => {});
    expect(fetchStatus).toHaveBeenCalledWith("/api/auth/status");
    expect(screen.queryByRole("link", { name: /institute account/ })).not.toBeInTheDocument();
  });

  it("says so instead of asking for a sign-in when this browser is already signed in", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ sign_in_required: true, signed_in: true }));
    render(<Join relay={null} onReady={() => {}} />);
    expect(
      await screen.findByText(/You're signed in with your institute account/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /institute account/ })).not.toBeInTheDocument();
  });

  it("links an existing key to the signed-in account by joining with it", async () => {
    const key = newSecretKey();
    const requests: { url: string; method?: string }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { method?: string }) => {
      requests.push({ url, method: init?.method });
      return url === "/api/auth/status"
        ? Response.json({ sign_in_required: true, signed_in: true })
        : Response.json({ handle: "meera" }, { status: 201 });
    });
    const onReady = vi.fn();
    render(<Join relay={null} onReady={onReady} />);
    await screen.findByText(/You're signed in with your institute account/);
    fireEvent.click(screen.getByRole("button", { name: "I have a key" }));
    fireEvent.change(screen.getByLabelText("Secret key"), {
      target: { value: nip19.nsecEncode(key) },
    });
    fireEvent.change(screen.getByLabelText(/^Handle/), { target: { value: "meera" } });
    fireEvent.click(screen.getByRole("button", { name: "Use this key" }));
    await waitFor(() => expect(onReady).toHaveBeenCalled());
    expect(requests.some((r) => r.url.endsWith("/api/join") && r.method === "POST")).toBe(true);
    expect(onReady.mock.calls[0][1]).toEqual(key);
  });

  it("doesn't ask a key that has already joined for a handle", async () => {
    const key = newSecretKey();
    const joins: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      if (url === "/api/auth/status")
        return Response.json({ sign_in_required: true, signed_in: true });
      if (url === "/.well-known/nostr.json")
        return Response.json({ names: { meera: publicKeyOf(key) } });
      if (url === "/api/members")
        return Response.json({
          members: [{ pubkey: publicKeyOf(key), handle: "meera", role: "student" }],
        });
      joins.push(JSON.parse(init?.body ?? "{}").handle);
      return Response.json({ handle: "meera" }, { status: 201 });
    });
    const onReady = vi.fn();
    render(<Join relay={null} onReady={onReady} />);
    await screen.findByText(/You're signed in with your institute account/);
    fireEvent.click(screen.getByRole("button", { name: "I have a key" }));
    // Until the key is pasted, it could be a new one that needs a handle.
    expect(await screen.findByLabelText("Handle")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Secret key"), {
      target: { value: nip19.nsecEncode(key) },
    });

    expect(await screen.findByText(/This key has already joined as meera/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Handle")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use this key" }));
    await waitFor(() => expect(onReady).toHaveBeenCalled());
    expect(joins).toEqual(["meera"]);
  });

  it("asks a key that hasn't joined for a handle, without a hint about an old one", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url === "/api/auth/status"
        ? Response.json({ sign_in_required: true, signed_in: true })
        : Response.json({ names: { meera: publicKeyOf(newSecretKey()) } }),
    );
    render(<Join relay={null} onReady={() => {}} />);
    await screen.findByText(/You're signed in with your institute account/);
    fireEvent.click(screen.getByRole("button", { name: "I have a key" }));
    fireEvent.change(screen.getByLabelText("Secret key"), {
      target: { value: nip19.nsecEncode(newSecretKey()) },
    });

    expect(screen.getByLabelText("Handle")).toBeInTheDocument();
    expect(screen.queryByText(/already joined/)).not.toBeInTheDocument();
    expect(screen.queryByText(/handle you joined with/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use this key" })).toBeDisabled();
  });

  it("uses a club's key on this browser without linking it or using up the sign-in", async () => {
    const key = newSecretKey();
    const requests: { url: string; method?: string }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { method?: string }) => {
      requests.push({ url, method: init?.method });
      if (url === "/api/auth/status")
        return Response.json({ sign_in_required: true, signed_in: true });
      if (url === "/.well-known/nostr.json")
        return Response.json({ names: { quizclub: publicKeyOf(key) } });
      if (url === "/api/members")
        return Response.json({
          members: [{ pubkey: publicKeyOf(key), handle: "quizclub", role: "club" }],
        });
      return Response.json(
        { error: "sign in from your own account, not the club's" },
        { status: 409 },
      );
    });
    const onReady = vi.fn();
    render(<Join relay={null} onReady={onReady} />);
    await screen.findByText(/You're signed in with your institute account/);
    fireEvent.click(screen.getByRole("button", { name: "I have a key" }));
    fireEvent.change(screen.getByLabelText("Secret key"), {
      target: { value: nip19.nsecEncode(key) },
    });

    expect(await screen.findByText(/This is the key of a club \(quizclub\)/)).toBeInTheDocument();
    expect(screen.getByText(/your institute account won't be linked to it/)).toBeInTheDocument();
    expect(screen.queryByText(/already joined as/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Handle")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Use this key" }));
    await waitFor(() => expect(onReady).toHaveBeenCalled());
    expect(onReady.mock.calls[0][1]).toEqual(key);
    // Nothing was sent to the server, so the sign-in is still there for their own key.
    expect(requests.filter((r) => r.method === "POST")).toEqual([]);
    expect(screen.queryByText(/not the club's/)).not.toBeInTheDocument();
  });

  it.each(["bhawan", "department"])("doesn't link the key of a %s either", async (role) => {
    const key = newSecretKey();
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { method?: string }) => {
      if (init?.method === "POST") posts.push(url);
      if (url === "/api/auth/status")
        return Response.json({ sign_in_required: true, signed_in: true });
      if (url === "/api/members")
        return Response.json({ members: [{ pubkey: publicKeyOf(key), handle: "office", role }] });
      return Response.json({ names: { office: publicKeyOf(key) } });
    });
    const onReady = vi.fn();
    render(<Join relay={null} onReady={onReady} />);
    await screen.findByText(/You're signed in with your institute account/);
    fireEvent.click(screen.getByRole("button", { name: "I have a key" }));
    fireEvent.change(screen.getByLabelText("Secret key"), {
      target: { value: nip19.nsecEncode(key) },
    });
    await screen.findByText(new RegExp(`This is the key of a ${role}`));
    fireEvent.click(screen.getByRole("button", { name: "Use this key" }));
    await waitFor(() => expect(onReady).toHaveBeenCalled());
    expect(posts).toEqual([]);
  });

  it("shows why the server refused a club's key when the roles couldn't be fetched", async () => {
    const key = newSecretKey();
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === "/api/auth/status")
        return Response.json({ sign_in_required: true, signed_in: true });
      if (url === "/.well-known/nostr.json")
        return Response.json({ names: { quizclub: publicKeyOf(key) } });
      return Response.json(
        { error: "sign in from your own account, not the club's" },
        { status: 409 },
      );
    });
    const onReady = vi.fn();
    render(<Join relay={null} onReady={onReady} />);
    await screen.findByText(/You're signed in with your institute account/);
    fireEvent.click(screen.getByRole("button", { name: "I have a key" }));
    fireEvent.change(screen.getByLabelText("Secret key"), {
      target: { value: nip19.nsecEncode(key) },
    });
    await screen.findByText(/This key has already joined as quizclub/);
    fireEvent.click(screen.getByRole("button", { name: "Use this key" }));

    expect(
      await screen.findByText("sign in from your own account, not the club's"),
    ).toBeInTheDocument();
    expect(onReady).not.toHaveBeenCalled();
  });
});
