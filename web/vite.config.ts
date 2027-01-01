import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The Python server runs on port 8000, and the optional club signer runs on port 8001.
// In development, Vite passes these paths on to them so everything looks like one site.
const server = "http://localhost:8000";
const signer = "http://localhost:8001";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      // NIP-98 checks the exact URL signed by the browser, including the Vite port.
      "/api/clubs": { target: signer, changeOrigin: false },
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
