import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import memoryAdapter, { MemoryAdapter } from "@tessera/adapter-memory";
import type { AdapterFactory, ConnectionConfig, ObjectRef } from "@tessera/core";
import type { CsvOptions, ExportProgress } from "../../shared/ipc";
import { AdapterRegistry } from "../adapters/registry";
import { SessionManager } from "../sessions/session-manager";
import { ExportService, extension, safeFileName } from "./export-service";

const ID = "6f1c2c7e-8d1b-4f6a-9b0e-2a7c1d3e4f5a";
const customers: ObjectRef = { path: ["demo", "customers"], kind: "table" };
const options: CsvOptions = {
  delimiter: ",",
  header: true,
  encoding: "utf8",
  nullText: "",
};

/** The memory adapter without `stream`, like engines that can only page. */
const pagingOnly: AdapterFactory = {
  ...memoryAdapter,
  capabilities: { ...memoryAdapter.capabilities, streaming: false },
  create: () => Object.assign(new MemoryAdapter(), { stream: undefined }),
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tessera-export-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function setup({ factory = memoryAdapter, readOnly = false, destination = "out.csv" as string | null } = {}) {
  const config: ConnectionConfig = {
    id: ID,
    name: "Dev",
    engine: "memory",
    options: {},
    readOnly,
  };
  const sessions = new SessionManager({
    registry: new AdapterRegistry().register(factory),
    connections: { getConnectionWithSecret: async () => ({ config }) },
  });
  await sessions.open(ID);
  const progress: ExportProgress[] = [];
  const shown: string[] = [];
  const chooseDestination = vi.fn(async (_name: string) => (destination ? join(dir, destination) : null));
  const exports = new ExportService({
    sessions,
    chooseDestination,
    progress: (p) => progress.push(p),
    showInFolder: (p) => shown.push(p),
    progressIntervalMs: 0,
  });
  return { sessions, exports, progress, shown, chooseDestination };
}

const lines = async (path: string) => (await readFile(path, "utf8")).trimEnd().split("\r\n");

describe("ExportService", () => {
  it("exports a whole table with the grid's filters and sort, in batches", async () => {
    const { exports, progress, chooseDestination } = await setup();
    const result = await exports.start({
      requestId: crypto.randomUUID(),
      source: {
        kind: "table",
        connectionId: ID,
        target: customers,
        filters: [{ field: "id", op: "lte", value: 3 }],
        sort: [{ field: "id", direction: "desc" }],
      },
      options: { format: "csv", csv: options },
      fileName: "customers",
    });
    expect(chooseDestination).toHaveBeenCalledWith("customers.csv");
    expect(result).toMatchObject({
      path: join(dir, "out.csv"),
      rows: 3,
      skippedFields: [],
    });
    const [header, ...rows] = await lines(result!.path);
    expect(header!.split(",")[0]).toBe("id");
    expect(rows.map((r) => r.split(",")[0])).toEqual(["3", "2", "1"]);
    expect(progress.at(-1)).toMatchObject({ rows: 3, bytes: result!.bytes });
  });

  it("pages through read on engines that can't stream", async () => {
    const { exports } = await setup({ factory: pagingOnly });
    const result = await exports.start({
      requestId: crypto.randomUUID(),
      source: {
        kind: "table",
        connectionId: ID,
        target: { path: ["demo", "orders"], kind: "table" },
      },
      options: { format: "csv", csv: options },
      fileName: "orders.csv",
    });
    expect(result!.rows).toBe(1000);
    expect(await lines(result!.path)).toHaveLength(1001);
  });

  it("runs a query again to export every row", async () => {
    const { exports } = await setup();
    const result = await exports.start({
      requestId: crypto.randomUUID(),
      source: {
        kind: "query",
        connectionId: ID,
        text: "SELECT * FROM orders;",
      },
      options: { format: "csv", csv: options },
      fileName: "q.csv",
    });
    expect(result!.rows).toBe(1000);
  });

  it("only runs a query again when that's safe", async () => {
    const run = async (factory: AdapterFactory, text: string) => {
      const { exports } = await setup({ factory });
      return exports.start({
        requestId: crypto.randomUUID(),
        source: { kind: "query", connectionId: ID, text },
        options: { format: "csv", csv: options },
        fileName: "q.csv",
      });
    };
    await expect(run(memoryAdapter, "SELECT * FROM orders; SELECT * FROM customers")).rejects.toMatchObject({
      code: "invalid-input",
      message: expect.stringMatching(/single statement/),
    });
    await expect(run(pagingOnly, "SELECT * FROM orders")).rejects.toMatchObject({ code: "unsupported" });
    const writing: AdapterFactory = {
      ...memoryAdapter,
      create: () =>
        Object.assign(new MemoryAdapter(), {
          analyzeQuery: (text: string) => [{ text, command: "INSERT", kind: "write" as const }],
        }),
    };
    await expect(run(writing, "INSERT INTO t SELECT 1 RETURNING *")).rejects.toMatchObject({
      code: "invalid-input",
      message: expect.stringMatching(/INSERT again/),
    });
    expect(await readdir(dir)).toEqual([]);
  });

  it("exports rows the UI already has, without reading the database again", async () => {
    const { exports } = await setup();
    const fields = [{ name: "n", type: "int", nullable: false, isPrimaryKey: false }];
    const result = await exports.start({
      requestId: crypto.randomUUID(),
      source: { kind: "rows", connectionId: ID, fields, records: [{ n: 1 }, { n: 2 }] },
      options: { format: "csv", csv: { ...options, header: false } },
      fileName: "r.csv",
    });
    expect(await readFile(result!.path, "utf8")).toBe("1\r\n2\r\n");
  });

  it("does nothing when the save dialog is closed", async () => {
    const { exports } = await setup({ destination: null });
    expect(
      await exports.start({
        requestId: crypto.randomUUID(),
        source: { kind: "table", connectionId: ID, target: customers },
        options: { format: "csv", csv: options },
        fileName: "c.csv",
      }),
    ).toBeNull();
  });

  it("refuses NULL text that would break the file, before asking where to save", async () => {
    const { exports, chooseDestination } = await setup();
    await expect(
      exports.start({
        requestId: crypto.randomUUID(),
        source: { kind: "table", connectionId: ID, target: customers },
        options: { format: "csv", csv: { ...options, nullText: "a,b" } },
        fileName: "c.csv",
      }),
    ).rejects.toMatchObject({ code: "invalid-input" });
    expect(chooseDestination).not.toHaveBeenCalled();
  });

  it("cancels a running export and leaves no file behind", async () => {
    const { exports, progress } = await setup();
    const requestId = crypto.randomUUID();
    const running = exports.start({
      requestId,
      source: {
        kind: "table",
        connectionId: ID,
        target: { path: ["demo", "orders"], kind: "table" },
      },
      options: { format: "csv", csv: options },
      fileName: "o.csv",
    });
    exports.cancel(requestId);
    await expect(running).rejects.toMatchObject({ code: "cancelled" });
    // The writer cleans up after the call settles.
    await vi.waitFor(async () => expect(await readdir(dir)).toEqual([]));
    expect(progress.filter((p) => p.rows === 1000)).toEqual([]);
  });

  it("shows only files it exported", async () => {
    const { exports, shown } = await setup();
    const result = await exports.start({
      requestId: crypto.randomUUID(),
      source: { kind: "table", connectionId: ID, target: customers },
      options: { format: "csv", csv: options },
      fileName: "c.csv",
    });
    exports.reveal(result!.path);
    expect(shown).toEqual([result!.path]);
    expect(() => exports.reveal(join(dir, "other.csv"))).toThrow(/only shows files it exported/);
  });
});

describe("safeFileName", () => {
  it("suggests a plain .csv file name", () => {
    expect(safeFileName("orders")).toBe("orders.csv");
    expect(safeFileName("orders.CSV")).toBe("orders.csv");
    expect(safeFileName("../a/b:c*?.csv")).toBe(".._a_b_c__.csv");
    expect(safeFileName("  ")).toBe("export.csv");
  });

  it("uses each format's extension", () => {
    expect(safeFileName("orders", extension({ format: "xlsx", xlsx: { header: true } }))).toBe("orders.xlsx");
    expect(safeFileName("orders", extension({ format: "json", json: { style: "lines" } }))).toBe("orders.jsonl");
    expect(safeFileName("orders.SQL", extension({ format: "sql", sql: { dialect: "mysql", table: "t", rowsPerStatement: 1 } }))).toBe("orders.sql");
  });
});
