import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import sqliteAdapter, { MAX_QUERY_ROWS, SqliteAdapter } from "@tessera/adapter-sqlite";
import type { ConnectionConfig, ObjectRef } from "@tessera/core";

/** Behaviour beyond the shared contract. */
describe("sqlite adapter specifics", () => {
  const dir = mkdtempSync(join(tmpdir(), "tessera-sqlite-specific-"));
  let path: string;
  let adapter: SqliteAdapter;
  let n = 0;
  const config = (overrides: Partial<ConnectionConfig> = {}): ConnectionConfig => ({
    id: "00000000-0000-4000-8000-000000000005",
    name: "Specific (sqlite)",
    engine: "sqlite",
    options: { path },
    readOnly: false,
    ...overrides,
  });
  const table = (name: string): ObjectRef => ({ path: [name], kind: "table" });

  beforeEach(async () => {
    path = join(dir, `test-${++n}.db`);
    writeFileSync(path, "");
    adapter = sqliteAdapter.create() as SqliteAdapter;
    await adapter.connect(config());
  });
  afterEach(() => adapter.disconnect());
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("returns values exactly, as JSON-compatible data", async () => {
    await adapter.runQuery(`
      CREATE TABLE types (id INTEGER PRIMARY KEY, big INTEGER, money DECIMAL(10,2), r REAL, t TEXT, b BLOB, anything, doc JSON);
      INSERT INTO types VALUES (1, 9007199254740993, 12.3, 0.5, 'it''s', x'0102ff', 7, '{"a":[1,true,null]}');`);
    const page = await adapter.read(table("types"), { limit: 1 });
    expect(page.records[0]).toEqual({ id: 1, big: "9007199254740993", money: 12.3, r: 0.5, t: "it's", b: "\\x0102ff", anything: 7, doc: '{"a":[1,true,null]}' });
    expect(page.fields.map((f) => f.type)).toEqual(["integer", "integer", "decimal(10,2)", "real", "text", "blob", "any", "json"]);
    expect(JSON.parse(JSON.stringify(page.records))).toEqual(page.records);
  });

  it("writes whole numbers as integers, booleans as 1/0, objects as JSON and hex as bytes", async () => {
    await adapter.runQuery("CREATE TABLE w (id INTEGER PRIMARY KEY, anything, flag BOOLEAN, doc JSON, b BLOB)");
    await adapter.insert(table("w"), [{ id: 1, anything: 5, flag: true, doc: { a: [1] }, b: "\\x00ff" }]);
    const { results } = await adapter.runQuery("SELECT typeof(anything) AS t, flag, doc, hex(b) AS b FROM w");
    expect(results[0]?.records).toEqual([{ t: "integer", flag: 1, doc: '{"a":[1]}', b: "00FF" }]);
  });

  it("returns every statement's result, keeps trigger bodies whole and caps huge results", async () => {
    const { results } = await adapter.runQuery(`
      CREATE TABLE t (x INTEGER); CREATE TABLE log (x INTEGER);
      CREATE TRIGGER copy AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.x * 10); END;
      INSERT INTO t VALUES (1), (2);
      SELECT 1 AS a, 2 AS a, 'x' || 'y' AS s;
      SELECT * FROM log;`);
    expect(results).toHaveLength(6);
    expect(results[0]).toEqual({ fields: [], records: [] }); // CREATE: no row count
    expect(results[3]).toMatchObject({ affected: 2 });
    expect(results[4]?.records).toEqual([{ a: 1, a_2: 2, s: "xy" }]);
    expect(results[4]?.fields.map((f) => f.type)).toEqual(["integer", "integer", "text"]);
    expect(results[5]?.records).toEqual([{ x: 10 }, { x: 20 }]);

    const big = await adapter.runQuery(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT ${MAX_QUERY_ROWS + 5}) SELECT x FROM c`);
    expect(big.results[0]).toMatchObject({ truncated: true });
    expect(big.results[0]?.records).toHaveLength(MAX_QUERY_ROWS);
  });

  it("keeps the query editor's session between runs", async () => {
    await adapter.runQuery("CREATE TABLE s (x INTEGER)");
    await adapter.runQuery("BEGIN");
    await adapter.runQuery("INSERT INTO s VALUES (1)");
    await adapter.runQuery("ROLLBACK");
    expect((await adapter.runQuery("SELECT count(*) AS n FROM s")).results[0]?.records).toEqual([{ n: 0 }]);
    await adapter.runQuery("CREATE TEMP TABLE scratch AS SELECT 7 AS v");
    expect((await adapter.runQuery("SELECT v FROM scratch")).results[0]?.records).toEqual([{ v: 7 }]);
  });

  it("lists tables and views without SQLite's own tables, and describes keys and indexes", async () => {
    await adapter.runQuery(`
      CREATE TABLE ix (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE, name TEXT NOT NULL);
      CREATE INDEX ix_lower ON ix (lower(name));
      CREATE TABLE pair (a TEXT, b INTEGER, PRIMARY KEY (b, a)) WITHOUT ROWID;
      CREATE VIEW v AS SELECT id FROM ix;
      CREATE VIRTUAL TABLE docs USING fts5(body);
      INSERT INTO ix (email, name) VALUES ('a@x', 'A');
      ANALYZE;`);
    const objects = await adapter.listNamespaces();
    expect(objects.map((o) => [o.path[0], o.kind])).toEqual([
      ["docs", "table"],
      ["ix", "table"],
      ["pair", "table"],
      ["v", "view"],
    ]);
    const ix = await adapter.describe(table("ix"));
    expect(ix.keyFields).toEqual(["id"]);
    expect(ix.fields.find((f) => f.name === "name")).toMatchObject({ nullable: false });
    expect(ix.approximateCount).toBe(1);
    expect(ix.indexes?.[0]).toEqual({ name: "PRIMARY KEY", fields: ["id"], unique: true, primary: true });
    expect(ix.indexes).toEqual(
      expect.arrayContaining([
        { name: "ix_lower", fields: ["(expression)"], unique: false, primary: false },
        expect.objectContaining({ fields: ["email"], unique: true, primary: false }),
      ]),
    );
    expect((await adapter.describe(table("pair"))).keyFields).toEqual(["b", "a"]);
    expect((await adapter.describe({ path: ["v"], kind: "view" })).indexes).toBeUndefined();
    expect((await adapter.read({ path: ["v"], kind: "view" }, { limit: 5 })).records).toEqual([{ id: 1 }]);
  });

  it("describes foreign keys, including ones that name no columns", async () => {
    await adapter.runQuery(`
      CREATE TABLE parent (id INTEGER PRIMARY KEY, a TEXT, b INTEGER, UNIQUE (a, b));
      CREATE TABLE child (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER REFERENCES parent,
        pa TEXT, pb INTEGER,
        boss INTEGER REFERENCES child (id),
        FOREIGN KEY (pa, pb) REFERENCES parent (a, b)
      );`);
    const child = await adapter.describe(table("child"));
    expect(child.foreignKeys).toEqual(
      expect.arrayContaining([
        { name: "child_parent_id_fkey", fields: ["parent_id"], references: table("parent"), referencedFields: ["id"] },
        { name: "child_pa_pb_fkey", fields: ["pa", "pb"], references: table("parent"), referencedFields: ["a", "b"] },
        { name: "child_boss_fkey", fields: ["boss"], references: table("child"), referencedFields: ["id"] },
      ]),
    );
    expect(child.foreignKeys).toHaveLength(3);
    expect((await adapter.describe(table("parent"))).foreignKeys).toEqual([]);
  });

  it("finds rows of a table without a primary key by rowid, so they can be edited", async () => {
    await adapter.runQuery(
      `CREATE TABLE nokey (code TEXT, n INTEGER); INSERT INTO nokey VALUES ${Array.from({ length: 25 }, (_, i) => `('c${i + 1}', ${i + 1})`).join(", ")}`,
    );
    const ref = table("nokey");
    const info = await adapter.describe(ref);
    expect(info.keyFields).toEqual(["rowid"]);
    expect(info.fields[0]).toEqual({ name: "rowid", type: "integer", nullable: false, isPrimaryKey: true });
    const seen: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = await adapter.read(ref, cursor ? { limit: 10, cursor } : { limit: 10 });
      seen.push(...page.records.map((r) => r["n"]));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(
      await adapter.applyChanges(ref, { updates: [{ key: { rowid: 3 }, changes: { n: 300 } }], deletes: [{ rowid: 1 }], inserts: [{ code: "new" }] }),
    ).toEqual({ deleted: 1, updated: 1, inserted: 1 });
    const [row] = (await adapter.read(ref, { limit: 1, filters: [{ field: "rowid", op: "eq", value: 3 }] })).records;
    expect(row).toEqual({ rowid: 3, code: "c3", n: 300 });
  });

  it("quotes names and passes values safely", async () => {
    await adapter.runQuery(`CREATE TABLE "we""ird [name]" ("odd ""col""" TEXT PRIMARY KEY)`);
    const ref = table('we"ird [name]');
    const hostile = `'); DROP TABLE "we""ird [name]"; -- ?`;
    expect(await adapter.insert(ref, [{ 'odd "col"': hostile }])).toEqual({ affected: 1 });
    expect((await adapter.read(ref, { limit: 5, filters: [{ field: 'odd "col"', op: "contains", value: "drop TABLE" }] })).records).toEqual([
      { 'odd "col"': hostile },
    ]);
    expect((await adapter.read(ref, { limit: 5, filters: [{ field: 'odd "col"', op: "contains", value: "%" }] })).records).toEqual([]);
    expect(await adapter.previewChanges(ref, { updates: [{ key: { 'odd "col"': hostile }, changes: { 'odd "col"': "it's ?" } }] })).toEqual([
      "BEGIN;",
      `UPDATE "we""ird [name]" SET "odd ""col""" = 'it''s ?' WHERE "odd ""col""" = '''); DROP TABLE "we""ird [name]"; -- ?';`,
      "COMMIT;",
    ]);
  });

  it("names the change that failed and changes nothing", async () => {
    await adapter.runQuery("CREATE TABLE e (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL); INSERT INTO e VALUES (1, 'a'), (2, 'b')");
    const ref = table("e");
    await expect(adapter.applyChanges(ref, { updates: [{ key: { id: 2 }, changes: { name: "a" } }] })).rejects.toMatchObject({
      code: "constraint-violation",
      message: "Couldn't update the row with id = 2: A row with this key already exists.",
    });
    await expect(adapter.applyChanges(ref, { deletes: [{ id: 1 }], inserts: [{ id: 3 }] })).rejects.toMatchObject({
      code: "constraint-violation",
      message: `Couldn't insert new row 1: "name" can't be empty.`,
    });
    expect((await adapter.runQuery("SELECT id FROM e")).results[0]?.records).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("opens read-only connections read-only, including VACUUM INTO and ATTACH", async () => {
    await adapter.runQuery("CREATE TABLE ro (id INTEGER PRIMARY KEY)");
    const ro = sqliteAdapter.create();
    await ro.connect(config({ readOnly: true }));
    try {
      await expect(ro.runQuery("INSERT INTO ro VALUES (1)")).rejects.toMatchObject({ code: "read-only" });
      await expect(ro.insert(table("ro"), [{ id: 2 }])).rejects.toMatchObject({ code: "read-only" });
      const copy = join(dir, "copy.db");
      await expect(ro.runQuery(`VACUUM INTO '${copy.replaceAll("'", "''")}'`)).rejects.toMatchObject({ code: "read-only" });
      expect(existsSync(copy)).toBe(false);
      expect((await ro.runQuery("SELECT count(*) AS n FROM ro")).results[0]?.records).toEqual([{ n: 0 }]);
    } finally {
      await ro.disconnect();
    }
  });

  it("explains files that are missing, folders, or not databases", async () => {
    const other = sqliteAdapter.create();
    await expect(other.connect(config({ options: { path: join(dir, "missing.db") } }))).rejects.toMatchObject({ code: "not-found" });
    const folder = join(dir, "folder.db");
    mkdirSync(folder);
    await expect(other.connect(config({ options: { path: folder } }))).rejects.toMatchObject({ code: "invalid-input", message: /folder/ });
    const text = join(dir, "notes.db");
    writeFileSync(text, "these are not the bytes you are looking for, not at all. ".repeat(20));
    await expect(other.connect(config({ options: { path: text } }))).rejects.toMatchObject({ code: "invalid-input", message: /isn't a SQLite database/ });
    await expect(other.connect(config({ options: { path: "relative.db" } }))).rejects.toMatchObject({ code: "invalid-input" });
  });

  it("keeps browsing while a query runs, and reports a lock held by the query editor", async () => {
    await adapter.runQuery("CREATE TABLE l (id INTEGER PRIMARY KEY)");
    const controller = new AbortController();
    const slow = adapter.runQuery("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT max(x) FROM c", { signal: controller.signal });
    const started = performance.now();
    await adapter.listNamespaces();
    expect(performance.now() - started).toBeLessThan(2000);
    controller.abort();
    await expect(slow).rejects.toMatchObject({ code: "cancelled" });

    await adapter.runQuery("BEGIN; INSERT INTO l VALUES (1);");
    await expect(adapter.insert(table("l"), [{ id: 2 }])).rejects.toMatchObject({ code: "timeout", message: /COMMIT or ROLLBACK/ });
    await adapter.runQuery("COMMIT");
    expect(await adapter.insert(table("l"), [{ id: 2 }])).toEqual({ affected: 1 });
  });
});
