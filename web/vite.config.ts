import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The Python server runs on port 8000. In development, Vite passes these paths on to it,
// so the web app and the server look like one site.
const server = "http://localhost:8000";

export default defineConfig({
  plugins: [react()],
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
