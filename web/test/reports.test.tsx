import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { finalizeEvent, Relay, verifyEvent } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import { Feed } from "../src/components/Feed";
import { Report } from "../src/components/Report";
import { Admin } from "../src/components/Admin";
import { newSecretKey } from "../src/lib/keys";
import { signReport } from "../src/lib/reports";

afterEach(() => vi.unstubAllGlobals());

const post = finalizeEvent(
  { kind: 1, content: "Example", tags: [], created_at: 1 },
  newSecretKey(),
);

it.each(["spam", "impersonation", "profanity", "other"] as const)("signs a %s report", (reason) => {
  const report = signReport(post, reason, newSecretKey());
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
});

it("lets a reporter retry after rejection and maps Abuse to profanity", async () => {
  const relay = new Relay("ws://localhost:8000");
  const publish = vi
    .spyOn(relay, "publish")
    .mockRejectedValueOnce(new Error())
    .mockResolvedValue("");
  render(<Report relay={relay} post={post} secretKey={newSecretKey()} />);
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
  expect(current.subscribe.mock.calls[2][0][0]).toEqual({
    kinds: [1, 1068, 31922, 31923],
    limit: 200,
  });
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
    <Admin handles={new Map()} secretKey={newSecretKey()}>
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

const poll = finalizeEvent(
  {
    kind: 1068,
    content: "Lunch?",
    created_at: 1,
    tags: [
      ["option", "a", "Rice"],
      ["option", "b", "Paneer"],
      ["endsAt", "2"],
    ],
  },
  newSecretKey(),
);

it("lets a member report a closed poll by event and author", async () => {
  const { relay, subscribe } = connectedRelay();
  const publish = vi.spyOn(relay, "publish").mockResolvedValue("");
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockImplementation(async () =>
        Response.json({ counts: { a: 0, b: 0 }, selected: [], voters: 0 }),
      ),
  );
  render(<Feed relay={relay} secretKey={newSecretKey()} handles={new Map()} />);
  act(() => {
    subscribe.mock.calls[0][1].onevent?.(poll);
    subscribe.mock.calls[0][1].oneose?.();
  });
  await screen.findByText("0 voters");
  fireEvent.click(screen.getByText("Report"));
  fireEvent.change(screen.getByLabelText("Report reason"), { target: { value: "profanity" } });
  fireEvent.click(screen.getByText("Send report"));
  await screen.findByText("Report sent to admins");
  expect(publish.mock.calls[0][0]).toMatchObject({
    kind: 1984,
    tags: [
      ["e", poll.id, "profanity"],
      ["p", poll.pubkey],
    ],
  });
});

it("shows admins the options of a hidden poll without fetching its results", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(
      Response.json([{ post: poll, reporter_count: 1, reasons: ["spam"], hidden: true }]),
    );
  vi.stubGlobal("fetch", request);
  render(
    <Admin handles={new Map()} secretKey={newSecretKey()}>
      Feed
    </Admin>,
  );
  fireEvent.click(await screen.findByText("Review reports"));
  expect(await screen.findByText("Paneer")).toBeVisible();
  expect(screen.getByText("Rice")).toBeVisible();
  expect(screen.getByText("Unhide")).toBeEnabled();
  expect(request).toHaveBeenCalledTimes(2);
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
    <Admin handles={new Map()} secretKey={newSecretKey()}>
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
    <Admin handles={new Map()} secretKey={newSecretKey()}>
      Feed
    </Admin>,
  );
  fireEvent.click(await screen.findByText("Review reports"));
  fireEvent.click(await screen.findByText("Ban author"));
  expect(request).toHaveBeenCalledTimes(2);
  confirm.mockRestore();
});
