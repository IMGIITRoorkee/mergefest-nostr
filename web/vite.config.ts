import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";

// The Python server runs on port 8000. In development, Vite passes these paths on to it,
// so the web app and the server look like one site.
const server = "http://localhost:8000";

export const BUILT_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss: http: https: data: blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

function cspPlugin(): Plugin {
  return {
    name: "chaupal-csp",
    transformIndexHtml(html, ctx) {
      // Development needs Vite's inline HMR preamble; only the built app gets the strict policy.
      if (ctx.server) return html;
      return {
        html,
        tags: [
          {
            tag: "meta",
            attrs: {
              "http-equiv": "Content-Security-Policy",
              content: BUILT_CSP,
            },
            injectTo: "head-prepend",
          },
        ],
      };
    },
  };
}

export default defineConfig({
  plugins: [react(), cspPlugin()],
  server: {
    proxy: {
      // NIP-98 checks the exact URL signed by the browser, including the Vite port.
      "/api": { target: server, changeOrigin: false, ws: true },
      "/.well-known": server,
      "/calendar": server,
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./test/setup.ts"],
  },
});
