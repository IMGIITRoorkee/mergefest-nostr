import { beforeEach, describe, expect, it, vi } from "vitest";
import source from "../public/sw.js?raw";

// Runs public/sw.js against a stand-in for the browser's service worker globals.

type FetchEvent = {
  request: { url: string; method: string; mode: string };
  respondWith: (response: Promise<Response>) => void;
};

function load(network: (url: string) => Promise<Response>) {
  const stored = new Map<string, Response>();
  const handlers: Record<string, (event: never) => void> = {};
  const cache = {
    put: vi.fn(async (key: string | { url: string }, response: Response) => {
      stored.set(typeof key === "string" ? key : new URL(key.url).pathname, response);
    }),
    match: async (key: string | { url: string }) =>
      stored.get(typeof key === "string" ? key : new URL(key.url).pathname)?.clone(),
    addAll: vi.fn(async (paths: string[]) => {
      for (const path of paths) stored.set(path, await network(`https://chaupal.example${path}`));
    }),
  };
  const self = {
    location: { origin: "https://chaupal.example" },
    addEventListener: (type: string, handler: (event: never) => void) => (handlers[type] = handler),
    skipWaiting: () => {},
    clients: { claim: () => {} },
  };
  const caches = { open: async () => cache, keys: async () => [], delete: async () => true };
  new Function("self", "caches", "fetch", source)(self, caches, (r: { url: string } | string) =>
    network(typeof r === "string" ? r : r.url),
  );

  async function install() {
    let done: Promise<unknown> | undefined;
    (handlers.install as (event: unknown) => void)({
      waitUntil: (p: Promise<unknown>) => (done = p),
    });
    await done;
  }

  async function open(path: string, mode = "navigate") {
    let response: Promise<Response> | undefined;
    const event: FetchEvent = {
      request: { url: `https://chaupal.example${path}`, method: "GET", mode },
      respondWith: (r) => (response = r),
    };
    (handlers.fetch as (event: FetchEvent) => void)(event);
    const result = await response;
    await new Promise((resolve) => setTimeout(resolve, 0)); // let the cache write finish
    return result;
  }
  return { open, install, cache, stored };
}

const page = () => new Response("<!doctype html>app", { headers: { "content-type": "text/html" } });

describe("service worker", () => {
  let online = true;
  let serve: (url: string) => Response;
  beforeEach(() => {
    online = true;
    serve = () => page();
  });
  const network = async (url: string) => {
    if (!online) throw new TypeError("offline");
    return serve(url);
  };

  it("saves the app page and serves it offline", async () => {
    const sw = load(network);
    await sw.open("/");
    online = false;
    expect(await (await sw.open("/#v1.abc"))!.text()).toBe("<!doctype html>app");
  });

  it.each([
    ["an .ics feed", "/calendar/quizclub.ics", "text/calendar"],
    ["/api/members", "/api/members", "application/json"],
  ])("doesn't let %s opened in a tab replace the app page", async (_, path, type) => {
    const sw = load(network);
    await sw.open("/");
    serve = () => new Response("not the app", { headers: { "content-type": type } });
    await sw.open(path);
    online = false;
    expect(await (await sw.open("/"))!.text()).toBe("<!doctype html>app");
  });

  it("doesn't save an error page", async () => {
    const sw = load(network);
    serve = () => new Response("down", { status: 502, headers: { "content-type": "text/html" } });
    await sw.open("/");
    expect(sw.cache.put).not.toHaveBeenCalled();
  });

  it("saves the part that formats long notices, for offline checks", async () => {
    const sw = load(network);
    const html = '<!doctype html><script src="/assets/index-abc.js"></script>';
    serve = () => new Response(html, { headers: { "content-type": "text/html" } });
    const files: Record<string, string> = {
      "/assets/index-abc.js": 'import("./NoticeMarkdown-x1_Y-2.js")',
      "/assets/NoticeMarkdown-x1_Y-2.js": "export default 1",
    };
    const pages = serve;
    serve = (url) => {
      const path = new URL(url, "https://chaupal.example").pathname;
      return path in files ? new Response(files[path]) : pages(url);
    };

    await sw.install();

    expect(sw.stored.has("/assets/NoticeMarkdown-x1_Y-2.js")).toBe(true);
  });

  it("leaves data requests alone", async () => {
    const sw = load(network);
    expect(await sw.open("/.well-known/nostr.json", "cors")).toBeUndefined();
  });
});
