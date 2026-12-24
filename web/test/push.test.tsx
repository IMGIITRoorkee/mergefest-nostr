import "fake-indexeddb/auto";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Alerts, needsInstall, Notice } from "../src/components/Alerts";
import {
  preferences,
  reconcile,
  savePreferences,
  saveSubscription,
  turnOff,
} from "../src/lib/push";
import "../src/push-sw";

const post = finalizeEvent(
  { kind: 1, tags: [], created_at: 1700000000, content: "Lecture moved" },
  generateSecretKey(),
);
const roster = { members: [{ pubkey: post.pubkey, role: "department", handle: "maths" }] };
const showNotification = vi.fn();
const openWindow = vi.fn();
const unsubscribe = vi.fn(async () => true);
const sub = {
  endpoint: "https://web.push.apple.com/abc",
  toJSON: () => ({
    endpoint: "https://web.push.apple.com/abc",
    keys: { auth: "auth", p256dh: "dh" },
  }),
  unsubscribe,
} as unknown as PushSubscription;
const reg = {
  pushManager: {
    getSubscription: vi.fn(async (): Promise<PushSubscription | null> => sub),
    subscribe: vi.fn(async () => sub),
  },
  showNotification,
} as unknown as ServiceWorkerRegistration;
const permission = vi.fn(async () => "granted");
const prefs = { token: "a".repeat(64), departments: [post.pubkey], key: "test-key" };
const request = vi.fn(async (url: string, init?: RequestInit) => {
  if (url === "/api/push/key") return Response.json({ key: "test-key" });
  if (url === "/api/members") return Response.json(roster);
  if (url === "/api/posts/" + post.id) return Response.json(post);
  if (url === "/api/push/subscription" && init?.method) return new Response(null, { status: 204 });
  throw new Error("Unexpected fetch");
});

beforeEach(async () => {
  vi.stubGlobal("registration", reg);
  vi.stubGlobal("clients", { openWindow });
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { permission: "granted", requestPermission: permission });
  vi.stubGlobal("fetch", request);
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { register: vi.fn(async () => reg), ready: Promise.resolve(reg) },
  });
  await savePreferences(prefs);
});

afterEach(async () => {
  await savePreferences();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
  history.replaceState(null, "", "/");
});

function dispatch(name: string, props: object) {
  const waitUntil = vi.fn();
  window.dispatchEvent(Object.assign(new Event(name), props, { waitUntil }));
  expect(waitUntil).toHaveBeenCalledOnce();
  return waitUntil.mock.calls[0][0] as Promise<void>;
}
function push(id = post.id) {
  return dispatch("push", { data: { text: () => id } });
}

it("verifies one preview across concurrent deliveries and opens the exact post", async () => {
  await Promise.all([push(), push()]);
  expect(showNotification).toHaveBeenCalledExactlyOnceWith(
    "@maths · Chaupal",
    expect.objectContaining({ body: post.content, data: post.id }),
  );
  await dispatch("notificationclick", { notification: { data: post.id, close: vi.fn() } });
  expect(openWindow).toHaveBeenCalledWith("/?notice=" + post.id);
  history.replaceState(null, "", "/?notice=" + post.id);
  render(<Notice />);
  expect(await screen.findByText("Lecture moved")).toBeInTheDocument();
});

it.each(["signature", "id", "author", "role", "offline", "invalid id"])(
  "keeps %s failures neutral",
  async (reason) => {
    if (reason === "signature")
      request.mockResolvedValueOnce(Response.json({ ...post, content: "Forged" }));
    if (reason === "id")
      request.mockResolvedValueOnce(Response.json({ ...post, id: "0".repeat(64) }));
    if (reason === "author") await savePreferences({ ...prefs, departments: ["b".repeat(64)] });
    if (reason === "role")
      request
        .mockResolvedValueOnce(Response.json(post))
        .mockResolvedValueOnce(Response.json({ members: [] }));
    if (reason === "offline") request.mockRejectedValueOnce(new Error("offline"));
    await push(reason === "invalid id" ? "https://example.org" : post.id);
    expect(showNotification).toHaveBeenCalledExactlyOnceWith(
      "Chaupal",
      expect.objectContaining({
        body: expect.stringContaining("Couldn’t verify"),
        data: undefined,
      }),
    );
    await dispatch("notificationclick", {
      notification: { data: "https://example.org", close: vi.fn() },
    });
    expect(openWindow).toHaveBeenCalledWith("/");
  },
);

it("rechecks visibility after a tap", async () => {
  history.replaceState(null, "", "/?notice=" + post.id);
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  render(<Notice />);
  expect(await screen.findByText("This notice is unavailable.")).toBeInTheDocument();
  expect(screen.queryByText(post.content)).toBeNull();
});

it("disables previews during offline cleanup and deletes only with the token", async () => {
  request.mockRejectedValueOnce(new Error("offline"));
  await expect(turnOff(reg, prefs)).rejects.toThrow();
  expect((await preferences())?.departments).toEqual([]);
  await push();
  expect(showNotification).not.toHaveBeenCalled();
  await reconcile(reg);
  expect(request).toHaveBeenLastCalledWith(
    "/api/push/subscription",
    expect.objectContaining({
      method: "DELETE",
      headers: expect.objectContaining({ Authorization: "Bearer " + prefs.token }),
      body: undefined,
    }),
  );
  expect(await preferences()).toBeUndefined();
});

it("renews a changed endpoint, rotates VAPID keys and respects revocation", async () => {
  await dispatch("pushsubscriptionchange", { newSubscription: sub });
  expect(request).toHaveBeenLastCalledWith(
    "/api/push/subscription",
    expect.objectContaining({
      body: expect.stringContaining(sub.endpoint),
    }),
  );
  await saveSubscription(reg, "rotated", prefs.departments);
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(reg.pushManager.subscribe).toHaveBeenCalledWith({
    userVisibleOnly: true,
    applicationServerKey: "rotated",
  });
  await dispatch("pushsubscriptionchange", { newSubscription: null });
  expect(await preferences()).toBeUndefined();
  expect(reg.pushManager.subscribe).toHaveBeenCalledOnce();
});

it("does not re-register an unchanged subscription on each visit", async () => {
  await reconcile(reg);
  request.mockClear();
  await reconcile(reg);
  expect(request).toHaveBeenCalledExactlyOnceWith("/api/push/key", { cache: "no-store" });
});

it("offers iPhone installation instructions before asking for permission", () => {
  expect(needsInstall("iPhone", false, 1)).toBe(true);
  expect(needsInstall("iPhone", true, 1)).toBe(false);
  expect(needsInstall("Macintosh", false, 5)).toBe(true);
});

it("enables anonymous alerts on tap, then removes the browser and server records", async () => {
  await savePreferences();
  vi.stubGlobal("Notification", { permission: "default", requestPermission: permission });
  vi.mocked(reg.pushManager.getSubscription).mockResolvedValueOnce(null);
  const user = userEvent.setup();
  render(
    <Alerts
      roles={
        new Map([
          [post.pubkey, "department"],
          ["other", "student"],
        ])
      }
      handles={new Map([[post.pubkey, "maths"]])}
    />,
  );
  await user.click(await screen.findByText("Department alerts"));
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  await user.click(screen.getByLabelText("@maths"));
  expect(permission).not.toHaveBeenCalled();
  await user.click(screen.getByText("Enable alerts"));
  expect(await screen.findByText("On")).toBeInTheDocument();
  expect(permission).toHaveBeenCalledOnce();
  expect((await preferences())?.departments).toEqual([post.pubkey]);
  await act(async () => {
    await user.click(screen.getByText("Turn off alerts"));
  });
  expect(await screen.findByText("Off")).toBeInTheDocument();
  expect(await preferences()).toBeUndefined();
});
