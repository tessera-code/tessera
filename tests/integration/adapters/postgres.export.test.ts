import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import postgres from "@tessera/adapter-postgres";
import type { DatabaseAdapter, StreamSource } from "@tessera/core";
import { postgresAvailable, startPostgres, type PostgresServer } from "../src/servers/postgres.js";

// CSV export (#25): a million rows stream from a real server with flat memory use.
const available = await postgresAvailable();

describe.skipIf(!available)("exporting a million rows from postgres", () => {
  let server: PostgresServer;
  let adapter: DatabaseAdapter;

  beforeAll(async () => {
    server = await startPostgres();
    adapter = postgres.create();
    await adapter.connect(server.config(), server.password);
    await adapter.runQuery(
      "DROP TABLE IF EXISTS public.tessera_export; CREATE TABLE public.tessera_export AS SELECT g AS id, md5(g::text) AS name, g * 1.5 AS amount FROM generate_series(1, 1000000) g;",
    );
  }, 120_000);
  afterAll(async () => {
    await adapter?.runQuery("DROP TABLE IF EXISTS public.tessera_export").catch(() => undefined);
    await adapter?.disconnect();
    await server?.stop();
  });

  // Measures what stays reachable, not garbage waiting to be collected.
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const heap = () => {
    gc();
    return process.memoryUsage().heapUsed;
  };

  const sources = (): Record<string, StreamSource> => ({
    table: { kind: "read", target: { path: [server.database, "public", "tessera_export"], kind: "table" } },
    query: { kind: "query", text: "SELECT * FROM public.tessera_export" },
  });

  it.each(["table", "query"])("streams every row of the %s", { timeout: 120_000 }, async (name) => {
    const baseline = heap();
    let peak = baseline;
    let rows = 0;
    let batches = 0;
    for await (const batch of adapter.stream!(sources()[name]!)) {
      rows += batch.records.length;
      if (++batches % 100 === 0) peak = Math.max(peak, heap());
    }
    expect(rows).toBe(1_000_000);
    // A million rows held at once would take hundreds of megabytes.
    expect(peak - baseline).toBeLessThan(16 * 1024 * 1024);
  });
});
