import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  build: {
    emptyOutDir: false,
    lib: {
      entry: "src/push-sw.ts",
      formats: ["iife"],
      name: "ChaupalPush",
      fileName: () => "push-sw.js",
    },
  },
});
