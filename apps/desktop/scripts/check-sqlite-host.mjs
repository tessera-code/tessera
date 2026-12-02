// Checks the bundled SQLite host (out/main/sqlite-host.js) the way the
// packaged app runs it: as a child process of the app's own Electron binary,
// using the node:sqlite built into Electron. CI runs it after `pnpm build` on
// every platform, so a host that doesn't start or can't open a database
// fails the build rather than a user's first connection.
//
// Usage: node scripts/check-sqlite-host.mjs (after electron-vite build)
import { fork, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electronPath from "electron";

// Both sides must be the same binary (the app forks the host from itself), so
// this script re-runs itself inside Electron when started with plain Node.
if (!process.versions.electron) {
  const run = spawnSync(electronPath, [fileURLToPath(import.meta.url)], { stdio: "inherit", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  process.exit(run.status ?? 1);
}

const host = join(dirname(fileURLToPath(import.meta.url)), "../out/main/sqlite-host.js");
const dir = mkdtempSync(join(tmpdir(), "tessera-host-check-"));
const file = join(dir, "check.db");
writeFileSync(file, "");

const child = fork(host, [], {
  serialization: "advanced",
  stdio: ["ignore", "inherit", "inherit", "ipc"],
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  execArgv: ["--disable-warning=ExperimentalWarning"],
});

let nextId = 1;
const pending = new Map();
child.on("message", (message) => {
  const settle = pending.get(message.id);
  pending.delete(message.id);
  settle?.(message);
});
child.on("exit", (code) => {
  for (const settle of pending.values()) settle({ ok: false, error: { message: `host exited (${code})` } });
});

function request(req) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, (m) => (m.ok ? resolve(m.value) : reject(new Error(m.error.message))));
    child.send({ id, request: req });
  });
}

const timer = setTimeout(() => fail(new Error("timed out")), 30_000);

function fail(err) {
  console.error(`SQLite host check failed: ${err.message}`);
  child.kill();
  rmSync(dir, { recursive: true, force: true });
  process.exit(1);
}

try {
  await request({ op: "open", path: file, readOnly: false });
  await request({
    op: "script",
    statements: ["CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)", "INSERT INTO t (name) VALUES ('a'), ('b')"],
    maxRows: 10,
  });
  const { changes } = await request({
    op: "transaction",
    statements: [{ sql: "UPDATE t SET name = ? WHERE id = ?", params: ["c", 2n] }],
    mustChange: [true],
  });
  const { rows } = await request({ op: "query", statement: { sql: "SELECT id, name, sqlite_version() FROM t ORDER BY id" } });
  if (changes[0] !== 1 || rows.length !== 2 || rows[1][1] !== "c") throw new Error(`unexpected result: ${JSON.stringify(rows, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  console.log(`SQLite host OK: SQLite ${rows[0][2]} in Electron on ${process.platform}-${process.arch}`);
  clearTimeout(timer);
  child.disconnect();
  child.once("exit", () => rmSync(dir, { recursive: true, force: true }));
} catch (err) {
  fail(err);
}
