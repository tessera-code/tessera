import { resolve } from "node:path";
import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Workspace packages (@tessera/*) ship TypeScript source, so they are bundled
// into the main and preload output instead of being required at runtime.
const bundleWorkspace = { externalizeDeps: { exclude: ["@tessera/core"] } };

export default defineConfig({
  main: {
    build: bundleWorkspace,
  },
  preload: {
    build: bundleWorkspace,
  },
  renderer: {
    resolve: {
      alias: { "@renderer": resolve(__dirname, "src/renderer/src") },
    },
    plugins: [react(), tailwindcss()],
  },
});
