import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { finalizeEvent, generateSecretKey, getPublicKey, Relay, verifyEvent } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import { Feed } from "../src/components/Feed";
import { Report } from "../src/components/Report";
import { Admin } from "../src/components/Admin";
import { signReport, adminRequest } from "../src/lib/reports";
import { extensionSigner, storedKeySigner } from "../src/lib/signer";
const newSecretKey = generateSecretKey;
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
  expect(current.subscribe.mock.calls.at(-1)![0][0]).toEqual({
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
    <Admin handles={new Map()} signer={storedKeySigner(generateSecretKey())}>
      Feed
    </Admin>,
  );
  fireEvent.click(await screen.findByText("Review reports"));
  await screen.findByText("2 reporters");
  fireEvent.change(screen.getByLabelText("Reason for the author (optional)"), {
    target: { value: "  Off topic  " },
  });
  fireEvent.click(screen.getByText("Hide"));
  await waitFor(() => expect(screen.getByText("Unhide")).toBeEnabled());
  const [url, options] = request.mock.calls[2];
  expect(url).toBe(window.location.origin + "/api/admin/posts/" + post.id + "/hide");
  expect(JSON.parse(options.body)).toEqual({ reason: "Off topic" });
  expect(screen.queryByLabelText("Reason for the author (optional)")).toBeNull();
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
  const key = newSecretKey();
  render(
    <Feed
      relay={relay}
      signer={storedKeySigner(key)}
      currentPubkey={getPublicKey(key)}
      secretKey={key}
      handles={new Map()}
    />,
  );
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
    <Admin handles={new Map()} signer={storedKeySigner(newSecretKey())}>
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

it("names the slot when reporting a profile or a calendar event, but not a post", async () => {
  const author = newSecretKey();
  const profileEvent = finalizeEvent(
    { kind: 0, content: JSON.stringify({ name: "Rude Name" }), tags: [], created_at: 1 },
    author,
  );
  expect(
    (await signReport(profileEvent, "profanity", storedKeySigner(newSecretKey()))).tags,
  ).toEqual([
    ["e", profileEvent.id, "profanity"],
    ["a", `0:${profileEvent.pubkey}:`],
    ["p", profileEvent.pubkey],
  ]);
  const calendar = finalizeEvent(
    {
      kind: 31923,
      content: "",
      tags: [
        ["d", "quiz-1"],
        ["title", "Quiz"],
        ["start", "1765000000"],
      ],
      created_at: 1,
    },
    author,
  );
  expect((await signReport(calendar, "spam", storedKeySigner(newSecretKey()))).tags).toContainEqual(
    ["a", `31923:${calendar.pubkey}:quiz-1`],
  );
  const plain = await signReport(post, "spam", storedKeySigner(newSecretKey()));
  expect(plain.tags.some((tag) => tag[0] === "a")).toBe(false);
});

it("lets members report a profile from a post and a calendar event from its card", () => {
  const { relay, subscribe } = connectedRelay();
  const author = newSecretKey();
  const note = finalizeEvent({ kind: 1, content: "Hello", tags: [], created_at: 3 }, author);
  const profileEvent = finalizeEvent(
    { kind: 0, content: JSON.stringify({ name: "Meera" }), tags: [], created_at: 1 },
    author,
  );
  const calendar = finalizeEvent(
    {
      kind: 31923,
      content: "",
      tags: [
        ["d", "quiz-1"],
        ["title", "Quiz night"],
        ["start", "1765000000"],
      ],
      created_at: 2,
    },
    author,
  );
  render(<Feed relay={relay} handles={new Map()} signer={storedKeySigner(newSecretKey())} />);
  act(() => {
    const handlers = subscribe.mock.calls[0][1];
    handlers.onevent?.(note);
    handlers.onevent?.(profileEvent);
    handlers.onevent?.(calendar);
    handlers.oneose?.();
  });
  // The author's post and the event card both offer "Report profile", since both are theirs.
  expect(screen.getAllByText("Report profile")).toHaveLength(2);
  expect(screen.getByText("Report event")).toBeInTheDocument();
});

it("shows a reported profile in the admin queue and hides it by its id", async () => {
  const profileEvent = finalizeEvent(
    {
      kind: 0,
      content: JSON.stringify({ name: "Rude Name", about: "rude bio" }),
      tags: [],
      created_at: 1,
    },
    newSecretKey(),
  );
  const summary = { post: profileEvent, reporter_count: 1, reasons: ["profanity"], hidden: false };
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([summary]))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json([{ ...summary, hidden: true }]));
  vi.stubGlobal("fetch", request);
  render(
    <Admin handles={new Map()} signer={storedKeySigner(newSecretKey())}>
      Feed
    </Admin>,
  );
  fireEvent.click(await screen.findByText("Review reports"));
  expect(await screen.findByText("Name: Rude Name")).toBeInTheDocument();
  expect(screen.getByText("rude bio")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Hide"));
  await waitFor(() => expect(screen.getByText("Unhide")).toBeEnabled());
  expect(request.mock.calls[2][0]).toBe(
    window.location.origin + "/api/admin/posts/" + profileEvent.id + "/hide",
  );
});

it("shows a reported calendar event as an event card in the admin queue", async () => {
  const calendar = finalizeEvent(
    {
      kind: 31923,
      content: "",
      tags: [
        ["d", "quiz-1"],
        ["title", "Offensive event"],
        ["start", "1765000000"],
      ],
      created_at: 1,
    },
    newSecretKey(),
  );
  const summary = { post: calendar, reporter_count: 2, reasons: ["spam"], hidden: false };
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json([summary])),
  );
  render(
    <Admin handles={new Map()} signer={storedKeySigner(newSecretKey())}>
      Feed
    </Admin>,
  );
  fireEvent.click(await screen.findByText("Review reports"));
  expect(await screen.findByText("Offensive event")).toBeInTheDocument();
  expect(screen.getByText("2 reporters")).toBeInTheDocument();
});

it("ignores a d tag on a profile when it signs the report's slot address", async () => {
  const author = newSecretKey();
  const profileWithD = finalizeEvent(
    {
      kind: 0,
      content: JSON.stringify({ name: "Rude Name" }),
      tags: [["d", "leftover"]],
      created_at: 1,
    },
    author,
  );
  expect(
    (await signReport(profileWithD, "profanity", storedKeySigner(newSecretKey()))).tags,
  ).toContainEqual(["a", `0:${profileWithD.pubkey}:`]);
});

it("hides a reported profile by its address, so an edit doesn't break the hide", async () => {
  const address = `0:${"a".repeat(64)}:`;
  const profileEvent = finalizeEvent(
    { kind: 0, content: JSON.stringify({ name: "Rude Name" }), tags: [], created_at: 1 },
    newSecretKey(),
  );
  const summary = {
    post: profileEvent,
    reporter_count: 1,
    reasons: ["profanity"],
    hidden: false,
    address,
  };
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([summary]))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json([{ ...summary, hidden: true }]));
  vi.stubGlobal("fetch", request);
  render(
    <Admin handles={new Map()} signer={storedKeySigner(newSecretKey())}>
      Feed
    </Admin>,
  );
  fireEvent.click(await screen.findByText("Review reports"));
  await screen.findByText("Name: Rude Name");
  fireEvent.click(screen.getByText("Hide"));
  await waitFor(() => expect(screen.getByText("Unhide")).toBeEnabled());
  expect(request.mock.calls[2][0]).toBe(
    window.location.origin + "/api/admin/slots/hide?address=" + encodeURIComponent(address),
  );
});

it("refreshes private notices on hide and unhide, even with no public posts", async () => {
  const { relay, subscribe } = connectedRelay();
  const key = newSecretKey();
  const url = window.location.origin + "/api/me/hidden-posts";
  const notices = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(
      Response.json([
        { id: post.id, created_at: 1, reason: "Off topic" },
        { id: poll.id, created_at: 2, reason: null },
      ]),
    )
    .mockResolvedValueOnce(Response.json([]));
  vi.stubGlobal("fetch", (path: string, options: RequestInit) =>
    path === url ? notices(options) : Promise.resolve(Response.json({})),
  );
  render(<Feed relay={relay} handles={new Map()} secretKey={key} />);
  await waitFor(() => expect(notices).toHaveBeenCalledTimes(1));
  const auth = JSON.parse(atob(notices.mock.calls[0][0].headers.Authorization.split(" ")[1]));
  expect(verifyEvent(auth)).toBe(true);
  expect(auth.tags).toEqual(
    expect.arrayContaining([
      ["u", url],
      ["method", "GET"],
    ]),
  );
  function change(from: string, to: string) {
    const sub = [...subscribe.mock.results]
      .reverse()
      .find((result) => result.value.id.startsWith("chaupal-feed:"))!.value;
    act(() => {
      sub.oncustom(["VISIBILITY", sub.id, from]);
      sub.oncustom(["VISIBILITY", sub.id, to]);
    });
  }
  change("initial", "hidden");
  expect(await screen.findByText("Hidden by a moderator: Off topic")).toBeVisible();
  expect(screen.getByText("Hidden by a moderator")).toBeVisible();
  change("hidden", "visible");
  await waitFor(() => expect(notices).toHaveBeenCalledTimes(3));
  expect(screen.queryByText(/Hidden by a moderator/)).toBeNull();
});

it("removes notices when switching authors or signing out", async () => {
  const { relay } = connectedRelay();
  const notices = vi
    .fn()
    .mockResolvedValueOnce(Response.json([{ id: post.id, created_at: 1, reason: "Off topic" }]))
    .mockResolvedValueOnce(Response.json([]));
  vi.stubGlobal("fetch", (path: string) =>
    String(path).endsWith("/api/me/hidden-posts") ? notices() : Promise.resolve(Response.json({})),
  );
  const props = { relay, handles: new Map() };
  const { rerender } = render(<Feed {...props} secretKey={newSecretKey()} />);
  await screen.findByText("Hidden by a moderator: Off topic");
  rerender(<Feed {...props} secretKey={newSecretKey()} />);
  expect(screen.queryByText(/Off topic/)).toBeNull();
  await waitFor(() => expect(notices).toHaveBeenCalledTimes(2));
  rerender(<Feed {...props} />);
  expect(notices).toHaveBeenCalledTimes(2);
});

it("shows private moderation notices on All posts but not Bookmarks", async () => {
  const { relay } = connectedRelay();
  vi.stubGlobal("fetch", async (path: string) =>
    String(path).endsWith("/api/me/hidden-posts")
      ? Response.json([{ id: post.id, created_at: 1, reason: "Off topic" }])
      : Response.json({}),
  );
  render(<Feed relay={relay} handles={new Map()} secretKey={newSecretKey()} />);
  const notice = "Hidden by a moderator: Off topic";
  expect(await screen.findByText(notice)).toBeVisible();
  fireEvent.click(screen.getByRole("tab", { name: "Bookmarks" }));
  expect(screen.queryByText(notice)).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "All posts" }));
  expect(await screen.findByText(notice)).toBeVisible();
});

it("keeps a reply and its expiry when a different post is hidden", () => {
  const { relay, subscribe } = connectedRelay();
  const key = newSecretKey();
  const feed = (secretKey: Uint8Array) => (
    <Feed
      relay={relay}
      handles={new Map()}
      signer={storedKeySigner(secretKey)}
      currentPubkey={getPublicKey(secretKey)}
      secretKey={secretKey}
    />
  );
  const { rerender } = render(feed(key));
  const other = finalizeEvent(
    { kind: 1, content: "Unrelated", tags: [], created_at: 2 },
    newSecretKey(),
  );
  function subscription() {
    return [...subscribe.mock.results]
      .reverse()
      .find((r) => r.value.id.startsWith("chaupal-feed:"))!.value;
  }
  function load(version: string, events: (typeof post)[]) {
    const sub = subscription();
    act(() => {
      sub.oncustom(["VISIBILITY", sub.id, version]);
      for (const event of events) sub.onevent(event);
      sub.oneose();
    });
  }
  function refresh(version: string) {
    const sub = subscription();
    act(() => sub.oncustom(["VISIBILITY", sub.id, version]));
    expect(screen.queryByText("Unrelated")).toBeNull();
    load(version, [post]);
  }
  load("a", [other, post]);
  fireEvent.click(screen.getAllByText("Reply")[1]);
  fireEvent.change(screen.getByLabelText("New reply"), { target: { value: "See you there!" } });
  fireEvent.change(screen.getByLabelText("Remove after"), { target: { value: "1d" } });
  refresh("b");
  expect(screen.getByLabelText("New reply")).toHaveValue("See you there!");
  expect(screen.getByLabelText("Remove after")).toHaveValue("1d");
  fireEvent.click(screen.getByText("Cancel"));
  refresh("c");
  expect(screen.queryByLabelText("New reply")).toBeNull();
  fireEvent.click(screen.getByText("Reply"));
  expect(screen.getByLabelText("New reply")).toHaveValue("");
  fireEvent.change(screen.getByLabelText("New reply"), { target: { value: "Private draft" } });
  rerender(feed(newSecretKey()));
  load("c", [post]);
  expect(screen.queryByLabelText("New reply")).toBeNull();
  fireEvent.click(screen.getByText("Reply"));
  expect(screen.getByLabelText("New reply")).toHaveValue("");
});

it("does not keep a moderated parent visible to show its reply draft", () => {
  const { relay, subscribe } = connectedRelay();
  const key = newSecretKey();
  render(
    <Feed
      relay={relay}
      handles={new Map()}
      signer={storedKeySigner(key)}
      currentPubkey={getPublicKey(key)}
      secretKey={key}
    />,
  );
  const sub = subscribe.mock.results[0].value;
  act(() => {
    sub.oncustom(["VISIBILITY", sub.id, "initial"]);
    sub.onevent(post);
    sub.oneose();
  });
  fireEvent.click(screen.getByText("Reply"));
  fireEvent.change(screen.getByLabelText("New reply"), { target: { value: "Unsent" } });
  act(() => sub.oncustom(["VISIBILITY", sub.id, "hidden"]));
  const current = [...subscribe.mock.results]
    .reverse()
    .find((r) => r.value.id.startsWith("chaupal-feed:"))!.value;
  act(() => current.oneose());
  expect(screen.queryByText("Example")).toBeNull();
  expect(screen.queryByLabelText("New reply")).toBeNull();
});
