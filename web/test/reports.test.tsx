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

it("removes old results and resubscribes on a visibility change", () => {
  let refresh: () => void;
  const close = vi.fn();
  vi.stubGlobal(
    "EventSource",
    class {
      set onmessage(fn: () => void) {
        refresh = fn;
      }
      close = close;
    },
  );
  const relay = new Relay("ws://localhost:8000");
  vi.spyOn(relay, "connected", "get").mockReturnValue(true);
  const subscribe = vi
    .spyOn(relay, "subscribe")
    .mockImplementation((filters, params) => relay.prepareSubscription(filters, params));
  const { unmount } = render(<Feed relay={relay} handles={new Map()} />);
  act(() => {
    subscribe.mock.calls[0][1].onevent?.(post);
    subscribe.mock.calls[0][1].oneose?.();
  });
  expect(screen.getByText("Example")).toBeInTheDocument();
  act(() => refresh());
  expect(screen.queryByText("Example")).toBeNull();
  expect(subscribe).toHaveBeenCalledTimes(2);
  unmount();
  expect(close).toHaveBeenCalled();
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
