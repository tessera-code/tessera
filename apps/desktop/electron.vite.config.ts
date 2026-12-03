import { resolve } from "node:path";
import { build, type Plugin } from "vite";
import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import pkg from "./package.json";

// Workspace packages (@tessera/*) ship TypeScript source, so they are bundled
// into the main and preload output instead of being required at runtime.
const workspacePackages = Object.keys(pkg.dependencies).filter((name) => name.startsWith("@tessera/"));
const bundleWorkspace = { externalizeDeps: { exclude: workspacePackages } };

/**
 * Builds the SQLite host (packages/adapters/sqlite/src/host.ts) after the main
 * process, as out/main/sqlite-host.js. It runs in its own child process (see
 * packages/adapters/sqlite/src/client.ts), so it is a separate bundle that
 * shares no code with the main process: as a second entry of the main build,
 * it would load the whole main process to reach shared helpers.
 */
function sqliteHost(): Plugin {
  return {
    name: "tessera:sqlite-host",
    apply: "build",
    async closeBundle() {
      await build({
        configFile: false,
        logLevel: "warn",
        build: {
          ssr: resolve(__dirname, "../../packages/adapters/sqlite/src/host.ts"),
          outDir: resolve(__dirname, "out/main"),
          emptyOutDir: false,
          minify: false,
          rollupOptions: { output: { format: "cjs", entryFileNames: "sqlite-host.js" } },
        },
      });
    },
  };
}

export default defineConfig({
  main: {
    build: {
      ...bundleWorkspace,
      rollupOptions: {
        // ssh2 (SSH tunnels) tries optional native speed-ups and falls back to plain
        // JavaScript when they can't load. They're never built (see pnpm-workspace.yaml),
        // so they stay out of the bundle and the fallback is used. @tessera/ssh is a
        // devDependency for the same reason: it's bundled, and electron-builder would
        // otherwise try to compile ssh2's native add-ons for the packaged app.
        external: ["cpu-features", /\.node$/],
      },
    },
    plugins: [sqliteHost()],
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
