import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { finalizeEvent, generateSecretKey, Relay, verifyEvent } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import { Feed } from "../src/components/Feed";
import { Report } from "../src/components/Report";
import { Admin } from "../src/components/Admin";
import { signReport, adminRequest } from "../src/lib/reports";
import { extensionSigner, storedKeySigner } from "../src/lib/signer";

afterEach(() => vi.unstubAllGlobals());

const post = finalizeEvent(
  { kind: 1, content: "Example", tags: [], created_at: 1 },
  generateSecretKey(),
);

function extensionFor(secretKey = generateSecretKey()) {
  window.nostr = {
    getPublicKey: async () => (await import("nostr-tools")).getPublicKey(secretKey),
    signEvent: async (template) => finalizeEvent(template, secretKey),
  };
  return extensionSigner();
}

it.each(["spam", "impersonation", "profanity", "other"] as const)(
  "signs a %s report",
  async (reason) => {
    const report = await signReport(post, reason, storedKeySigner(generateSecretKey()));
    expect(report.kind).toBe(1984);
    expect(verifyEvent(JSON.parse(JSON.stringify(report)))).toBe(true);
    expect(report.tags).toEqual(
      reason === "impersonation"
        ? [
            ["e", post.id],
            ["p", post.pubkey, reason],
          ]
        : [
            ["e", post.id, reason],
            ["p", post.pubkey],
          ],
    );
  },
);

it("lets a reporter retry after rejection and maps Abuse to profanity", async () => {
  const relay = new Relay("ws://localhost:8000");
  const publish = vi
    .spyOn(relay, "publish")
    .mockRejectedValueOnce(new Error())
    .mockResolvedValue("");
  render(<Report relay={relay} post={post} signer={storedKeySigner(generateSecretKey())} />);
  fireEvent.click(screen.getByText("Report"));
  fireEvent.change(screen.getByLabelText("Report reason"), { target: { value: "profanity" } });
  fireEvent.click(screen.getByText("Send report"));
  await screen.findByRole("alert");
  expect(publish.mock.calls[0][0].tags[0][2]).toBe("profanity");
  fireEvent.click(screen.getByText("Send report"));
  await screen.findByText("Report sent to admins");
});

function connectedRelay() {
  const relay = new Relay("ws://localhost:8000");
  vi.spyOn(relay, "connected", "get").mockReturnValue(true);
  const subscribe = vi
    .spyOn(relay, "subscribe")
    .mockImplementation((filters, params) => relay.prepareSubscription(filters, params));
  return { relay, subscribe };
}

it.each(["live", "after reconnect"])("refreshes posts when visibility changes %s", (when) => {
  const first = connectedRelay();
  const handles = new Map<string, string>();
  const { rerender } = render(<Feed relay={first.relay} handles={handles} />);
  const sub = first.subscribe.mock.results[0].value;
  expect(sub.id).toBe("chaupal-feed:1");
  act(() => {
    sub.oncustom(["VISIBILITY", sub.id, "initial"]);
    first.subscribe.mock.calls[0][1].onevent?.(post);
    first.subscribe.mock.calls[0][1].oneose?.();
  });
  expect(screen.getByText("Example")).toBeInTheDocument();

  const current = when === "live" ? first : connectedRelay();
  rerender(<Feed relay={current.relay} handles={handles} />);
  const active = current.subscribe.mock.results[0].value;
  act(() => active.oncustom(["VISIBILITY", active.id, "changed"]));
  expect(active.closed).toBe(true);
  expect(screen.queryByText("Example")).toBeNull();
  expect(current.subscribe).toHaveBeenCalledTimes(3);
  expect(current.subscribe.mock.calls[2][0][0]).toEqual({ kinds: [1, 31922, 31923], limit: 200 });
});

it("loads the admin queue and signs the hide request for the selected post", async () => {
  const summary = { post, reporter_count: 2, reasons: ["spam"], hidden: false };
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([summary]))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json([{ ...summary, hidden: true }]));
  vi.stubGlobal("fetch", request);
  render(
    <Admin handles={new Map()} signer={storedKeySigner(generateSecretKey())}>
      Feed
    </Admin>,
  );
  fireEvent.click(await screen.findByText("Review reports"));
  await screen.findByText("2 reporters");
  fireEvent.click(screen.getByText("Hide"));
  await waitFor(() => expect(screen.getByText("Unhide")).toBeEnabled());
  const [url, options] = request.mock.calls[2];
  expect(url).toBe(window.location.origin + "/api/admin/posts/" + post.id + "/hide");
  const event = JSON.parse(atob(options.headers.Authorization.split(" ")[1]));
  expect(verifyEvent(event)).toBe(true);
  expect(event.tags).toEqual(
    expect.arrayContaining([
      ["u", url],
      ["method", "POST"],
    ]),
  );
});

it("signs report events through an extension signer", async () => {
  const signer = extensionFor();
  const report = await signReport(post, "spam", signer);
  expect(verifyEvent(JSON.parse(JSON.stringify(report)))).toBe(true);
});

it("sends extension-signed authorization for admin requests", async () => {
  const signer = extensionFor();
  const request = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", request);
  const response = await adminRequest(signer, "reports");
  expect(response.ok).toBe(true);
  const [url, options] = request.mock.calls[0];
  const event = JSON.parse(atob(options.headers.Authorization.split(" ")[1]));
  expect(verifyEvent(event)).toBe(true);
  expect(event.tags).toEqual(
    expect.arrayContaining([
      ["u", url],
      ["method", "GET"],
    ]),
  );
});

it("shows the report action for an extension signer", () => {
  const relay = new Relay("ws://localhost:8000");
  vi.spyOn(relay, "connected", "get").mockReturnValue(true);
  const subscribe = vi
    .spyOn(relay, "subscribe")
    .mockImplementation((filters, params) => relay.prepareSubscription(filters, params));
  render(<Feed relay={relay} handles={new Map()} signer={extensionFor()} />);
  act(() => {
    subscribe.mock.calls[0][1].onevent?.(post);
    subscribe.mock.calls[0][1].oneose?.();
  });
  expect(screen.getByRole("button", { name: "Report" })).toBeInTheDocument();
});

it("does not prompt an extension signer for admin authorization until Admin tools is clicked", async () => {
  const signer = extensionFor();
  const signEvent = vi.spyOn(window.nostr!, "signEvent");
  const request = vi.fn().mockResolvedValue(Response.json([]));
  vi.stubGlobal("fetch", request);
  render(
    <Admin handles={new Map()} signer={signer}>
      Feed
    </Admin>,
  );
  expect(signEvent).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Admin tools" }));
  await screen.findByText("No reported posts.");
  expect(signEvent).toHaveBeenCalledOnce();
});
it("bans the author of a reported post after confirming, and reloads the queue", async () => {
  const summary = { post, reporter_count: 2, reasons: ["spam"], hidden: false };
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([summary]))
    .mockResolvedValueOnce(Response.json({ banned: post.pubkey }))
    .mockResolvedValueOnce(Response.json([]));
  vi.stubGlobal("fetch", request);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  render(
    <Admin handles={new Map()} signer={storedKeySigner(generateSecretKey())}>
      Feed
    </Admin>,
  );
  fireEvent.click(await screen.findByText("Review reports"));
  await screen.findByText("2 reporters");
  fireEvent.click(screen.getByText("Ban author"));
  await waitFor(() => expect(screen.getByText("No reported posts.")).toBeInTheDocument());
  expect(confirm).toHaveBeenCalled();
  const [url, options] = request.mock.calls[2];
  expect(url).toBe(window.location.origin + "/api/admin/bans/" + post.pubkey);
  expect(options.method).toBe("POST");
  confirm.mockRestore();
});

it("doesn't ban anyone if the admin says no", async () => {
  const summary = { post, reporter_count: 1, reasons: ["spam"], hidden: false };
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([summary]));
  vi.stubGlobal("fetch", request);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(
    <Admin handles={new Map()} signer={storedKeySigner(generateSecretKey())}>
      Feed
    </Admin>,
  );
  fireEvent.click(await screen.findByText("Review reports"));
  fireEvent.click(await screen.findByText("Ban author"));
  expect(request).toHaveBeenCalledTimes(2);
  confirm.mockRestore();
});
