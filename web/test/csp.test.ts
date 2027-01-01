import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, createServer } from "vite";
import { expect, it } from "vitest";
import { BUILT_CSP } from "../vite.config";

const WEB_ROOT = resolve(__dirname, "..");

function parseDirectives(policy: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of policy.split(";")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length > 0) {
      map.set(tokens[0], tokens.slice(1));
    }
  }
  return map;
}

it("injects a strict Content Security Policy into the built index.html without unsafe script directives", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "chaupal-csp-"));
  try {
    await build({
      root: WEB_ROOT,
      configFile: join(WEB_ROOT, "vite.config.ts"),
      logLevel: "silent",
      build: { outDir, emptyOutDir: true },
    });

    const builtHtml = readFileSync(join(outDir, "index.html"), "utf8");
    const doc = new DOMParser().parseFromString(builtHtml, "text/html");
    const meta = doc.querySelector('meta[http-equiv="Content-Security-Policy"]');
    const firstScript = doc.querySelector("script");
    expect(meta).not.toBeNull();
    expect(firstScript).not.toBeNull();
    expect(
      meta!.compareDocumentPosition(firstScript!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const content = meta!.getAttribute("content") ?? "";
    expect(content).toBe(BUILT_CSP);

    const directives = parseDirectives(content);
    const scriptSrc = directives.get("script-src") ?? [];
    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).toContain("'wasm-unsafe-eval'");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("'unsafe-eval'");

    expect(directives.get("img-src")).toEqual(
      expect.arrayContaining(["'self'", "https:", "data:", "blob:"]),
    );
    expect(directives.get("connect-src")).toEqual(
      expect.arrayContaining(["'self'", "ws:", "wss:", "http:", "https:"]),
    );
    expect(directives.get("worker-src")).toEqual(expect.arrayContaining(["'self'", "blob:"]));
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'self'"]);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

it("does not inject the built CSP into the dev server HTML", async () => {
  const server = await createServer({
    root: WEB_ROOT,
    configFile: join(WEB_ROOT, "vite.config.ts"),
    logLevel: "silent",
    server: { middlewareMode: true },
    appType: "custom",
  });
  try {
    const rawHtml = readFileSync(join(WEB_ROOT, "index.html"), "utf8");
    const devHtml = await server.transformIndexHtml("/", rawHtml);
    expect(devHtml).not.toContain('http-equiv="Content-Security-Policy"');
  } finally {
    await server.close();
  }
});
