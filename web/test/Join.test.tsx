import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { generateSecretKey, getPublicKey, Relay } from "nostr-tools";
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
