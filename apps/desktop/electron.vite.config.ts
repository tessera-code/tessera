import { resolve } from "node:path";
import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import pkg from "./package.json";

// Workspace packages (@tessera/*) ship TypeScript source, so they are bundled
// into the main and preload output instead of being required at runtime.
const workspacePackages = Object.keys(pkg.dependencies).filter((name) => name.startsWith("@tessera/"));
const bundleWorkspace = { externalizeDeps: { exclude: workspacePackages } };

export default defineConfig({
  main: {
    build: {
      ...bundleWorkspace,
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/main/index.ts"),
          // The SQLite adapter runs this in a child process (see packages/adapters/sqlite/src/client.ts).
          "sqlite-host": resolve(__dirname, "../../packages/adapters/sqlite/src/host.ts"),
        },
      },
    },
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
