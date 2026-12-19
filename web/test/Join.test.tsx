import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { nip19 } from "nostr-tools";
import { newSecretKey } from "../src/lib/keys";
import { Join } from "../src/components/Join";

describe("Join with sign-in", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url === "/api/auth/status" ? { sign_in_required: true, signed_in: false } : {}),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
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
    expect(onReady.mock.calls[0][0]).toEqual(key);
  });
});
