import { describe, expect, it } from "vitest";
import type { ConnectionConfig, ObjectRef } from "@tessera/core";
import factory, { MAX_PAGE_SIZE, MemoryAdapter } from "./index.js";

const config = (options: ConnectionConfig["options"] = {}): ConnectionConfig => ({
  id: "6f1c2c7e-8d1b-4f6a-9b0e-2a7c1d3e4f5a",
  name: "Memory",
  engine: "memory",
  options,
  readOnly: false,
});
const customers: ObjectRef = { path: ["demo", "customers"], kind: "table" };

async function connected(): Promise<MemoryAdapter> {
  const adapter = factory.create() as MemoryAdapter;
  await adapter.connect(config());
  return adapter;
}

describe("MemoryAdapter", () => {
  it("fails every call before connecting", async () => {
    await expect(new MemoryAdapter().ping()).rejects.toMatchObject({ code: "not-connected" });
  });

  it("checks the password when asked to", async () => {
    await expect(new MemoryAdapter().connect(config({ requirePassword: true }), "wrong")).rejects.toMatchObject({
      code: "auth-failed",
    });
    await expect(new MemoryAdapter().connect(config({ requirePassword: true }), "memory")).resolves.toBeUndefined();
  });

  it("lists databases and tables and describes a table", async () => {
    const adapter = await connected();
    expect(await adapter.listNamespaces()).toEqual([{ path: ["demo"], kind: "database", hasChildren: true }]);
    expect((await adapter.listNamespaces({ path: ["demo"], kind: "database" })).map((n) => n.path[1])).toEqual([
      "customers",
      "orders",
    ]);
    const info = await adapter.describe(customers);
    expect(info.keyFields).toEqual(["id"]);
    expect(info.approximateCount).toBe(250);
    await expect(adapter.describe({ path: ["demo", "nope"], kind: "table" })).rejects.toMatchObject({ code: "not-found" });
  });

  it("pages through rows with a cursor", async () => {
    const adapter = await connected();
    const first = await adapter.read(customers, { limit: 100 });
    expect(first.records).toHaveLength(100);
    const second = await adapter.read(customers, { limit: 100, cursor: first.nextCursor! });
    const third = await adapter.read(customers, { limit: 100, cursor: second.nextCursor! });
    expect(third.records).toHaveLength(50);
    expect(third.nextCursor).toBeUndefined();
    expect((await adapter.read(customers, { limit: 1_000_000 })).records.length).toBeLessThanOrEqual(MAX_PAGE_SIZE);
  });

  it("filters and sorts", async () => {
    const adapter = await connected();
    const page = await adapter.read(customers, {
      limit: 5,
      filters: [{ field: "email", op: "isNull" }],
      sort: [{ field: "id", direction: "desc" }],
    });
    expect(page.records.map((r) => r["id"])).toEqual([246, 239, 232, 225, 218]);
    await expect(adapter.read(customers, { limit: 5, filters: [{ field: "nope", op: "eq", value: 1 }] })).rejects.toMatchObject({
      code: "invalid-input",
    });
  });

  it("inserts, updates and deletes by key", async () => {
    const adapter = await connected();
    expect(await adapter.insert(customers, [{ id: 999, name: "New", created_at: "2026-01-01T00:00:00.000Z" }])).toEqual({ affected: 1 });
    await expect(adapter.insert(customers, [{ id: 999, name: "Dup" }])).rejects.toMatchObject({ code: "constraint-violation" });
    await expect(adapter.insert(customers, [{ name: "No id" }])).rejects.toMatchObject({ code: "constraint-violation" });

    expect(await adapter.update(customers, { id: 999 }, { name: "Renamed" })).toEqual({ affected: 1 });
    expect(await adapter.update(customers, { id: 12345 }, { name: "x" })).toEqual({ affected: 0 });
    const [row] = (await adapter.read(customers, { limit: 1, filters: [{ field: "id", op: "eq", value: 999 }] })).records;
    expect(row).toMatchObject({ id: 999, name: "Renamed", email: null });

    expect(await adapter.delete(customers, [{ id: 999 }, { id: 1 }])).toEqual({ affected: 2 });
    expect((await adapter.describe(customers)).approximateCount).toBe(249);
  });

  it("runs its tiny query language", async () => {
    const adapter = await connected();
    const result = await adapter.runQuery("SELECT * FROM orders;");
    expect(result.results[0]!.records).toHaveLength(1000);
    await expect(adapter.runQuery("FAIL permission-denied")).rejects.toMatchObject({ code: "permission-denied" });
    await expect(adapter.runQuery("FAIL whatever")).rejects.toMatchObject({ code: "query-failed" });
    await expect(adapter.runQuery("DROP TABLE orders")).rejects.toMatchObject({ code: "query-failed" });
  });

  it("stops a SLEEP when cancelled", async () => {
    const adapter = await connected();
    const controller = new AbortController();
    const running = adapter.runQuery("SLEEP 10000", { signal: controller.signal });
    controller.abort();
    await expect(running).rejects.toMatchObject({ code: "cancelled" });
  });

  it("gives each instance its own data", async () => {
    const a = await connected();
    const b = await connected();
    await a.delete(customers, [{ id: 1 }]);
    expect((await b.describe(customers)).approximateCount).toBe(250);
  });
});
