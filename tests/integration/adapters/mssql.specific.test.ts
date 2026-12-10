import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mssqlAdapter, { MssqlAdapter } from "@tessera/adapter-mssql";
import type { ObjectRef } from "@tessera/core";
import { mssqlAvailable, startMssql, type MssqlServer } from "../src/servers/mssql.js";

const available = await mssqlAvailable();

/** Behaviour beyond the shared contract. */
describe.skipIf(!available)("mssql adapter specifics", () => {
  let server: MssqlServer;
  let adapter: MssqlAdapter;
  const schema = "tessera_specific";
  const table = (name: string): ObjectRef => ({ path: [server.database, schema, name], kind: "table" });

  beforeAll(async () => {
    server = await startMssql();
  });
  afterAll(() => server?.stop());
  beforeEach(async () => {
    adapter = mssqlAdapter.create() as MssqlAdapter;
    await adapter.connect(server.config(), server.password);
    // Drop the schema's foreign keys, tables and views, then the schema, so each test starts clean.
    await adapter.runQuery(`
      DECLARE @sql nvarchar(max) = N'';
      SELECT @sql += N'ALTER TABLE ' + QUOTENAME(s.name) + N'.' + QUOTENAME(t.name) + N' DROP CONSTRAINT ' + QUOTENAME(fk.name) + N'; '
      FROM sys.foreign_keys fk JOIN sys.tables t ON t.object_id = fk.parent_object_id JOIN sys.schemas s ON s.schema_id = t.schema_id
      WHERE s.name = N'${schema}';
      SELECT @sql += N'DROP ' + CASE o.type WHEN 'V' THEN N'VIEW ' ELSE N'TABLE ' END + QUOTENAME(s.name) + N'.' + QUOTENAME(o.name) + N'; '
      FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE s.name = N'${schema}' AND o.type IN ('U', 'V');
      EXEC (@sql);
      IF SCHEMA_ID(N'${schema}') IS NOT NULL DROP SCHEMA ${schema};
      GO
      CREATE SCHEMA ${schema};`);
  });
  afterEach(() => adapter.disconnect());

  it("returns values exactly, as JSON-compatible data", async () => {
    await adapter.runQuery(`
      CREATE TABLE ${schema}.types (
        id INT PRIMARY KEY, big BIGINT, small_big BIGINT, wide DECIMAL(38,4), price DECIMAL(10,2), cash MONEY,
        at DATETIME2(7), old DATETIME, day DATE, clock TIME(3), zoned DATETIMEOFFSET(3),
        bytes VARBINARY(8), guid UNIQUEIDENTIFIER, flag BIT, txt NVARCHAR(20));
      INSERT INTO ${schema}.types VALUES (1, 9007199254740993, 42, 12345678901234567890.1234, 12.30, 922337203685477.5807,
        '2026-12-01 10:15:30.1234567', '2026-12-01 10:15:30.123', '2026-12-01', '10:15:30.123', '2026-12-01 10:15:30.123 +02:00',
        0x0102FF, '6F9619FF-8B86-D011-B42D-00C04FC964FF', 1, N'Grüße ✓');`);
    const page = await adapter.read(table("types"), { limit: 1 });
    expect(page.records[0]).toEqual({
      id: 1,
      big: "9007199254740993",
      small_big: 42,
      wide: "12345678901234567890.1234",
      price: 12.3,
      cash: "922337203685477.5807",
      at: "2026-12-01 10:15:30.1234567",
      old: "2026-12-01 10:15:30.123",
      day: "2026-12-01",
      clock: "10:15:30.123",
      zoned: "2026-12-01 10:15:30.123 +02:00",
      bytes: "\\x0102ff",
      guid: "6F9619FF-8B86-D011-B42D-00C04FC964FF",
      flag: true,
      txt: "Grüße ✓",
    });
    expect(page.fields.map((f) => f.type)).toEqual([
      "int",
      "bigint",
      "bigint",
      "decimal(38,4)",
      "decimal(10,2)",
      "money",
      "datetime2",
      "datetime",
      "date",
      "time(3)",
      "datetimeoffset(3)",
      "varbinary(8)",
      "uniqueidentifier",
      "bit",
      "nvarchar(20)",
    ]);
    expect(JSON.parse(JSON.stringify(page.records))).toEqual(page.records);
  });

  it("runs batches with GO, returning every result set and row count in order", async () => {
    const { results } = await adapter.runQuery(`
      CREATE TABLE ${schema}.t (x INT);
      INSERT INTO ${schema}.t VALUES (1), (2);
      SELECT 1 AS a, 2 AS a
      SELECT x FROM ${schema}.t ORDER BY x
      UPDATE ${schema}.t SET x = x * 10
      GO
      DECLARE @n int = (SELECT COUNT(*) FROM ${schema}.t);
      SELECT @n AS n, CAST('2026-12-01 10:15:30.123' AS datetime2(3)) AS at`);
    expect(results.map((r) => (r.fields.length ? r.records : r.affected))).toEqual([
      2,
      [{ a: 1, a_2: 2 }],
      [{ x: 1 }, { x: 2 }],
      2,
      1, // the server counts DECLARE … = (SELECT …) as one row, as SSMS shows
      [{ n: 2, at: "2026-12-01 10:15:30.123" }],
    ]);
  });

  it("keeps the query editor's session between runs", async () => {
    await adapter.runQuery("CREATE TABLE #scratch (v INT); INSERT INTO #scratch VALUES (7)");
    expect((await adapter.runQuery("SELECT v FROM #scratch")).results[0]?.records).toEqual([{ v: 7 }]);
    await adapter.runQuery(`CREATE TABLE ${schema}.s (x INT)`);
    await adapter.runQuery("BEGIN TRANSACTION");
    await adapter.runQuery(`INSERT INTO ${schema}.s VALUES (1)`);
    await adapter.runQuery("ROLLBACK");
    expect((await adapter.runQuery(`SELECT COUNT(*) AS n FROM ${schema}.s`)).results[0]?.records).toEqual([{ n: 0 }]);
  });

  it("describes foreign keys, in column order, across schemas", async () => {
    await adapter.runQuery(`
      CREATE TABLE ${schema}.parent (a INT NOT NULL, b INT NOT NULL, PRIMARY KEY (b, a));
      CREATE TABLE ${schema}.child (
        id INT PRIMARY KEY, pb INT, pa INT, boss INT,
        CONSTRAINT fk_parent FOREIGN KEY (pb, pa) REFERENCES ${schema}.parent (b, a),
        CONSTRAINT fk_boss FOREIGN KEY (boss) REFERENCES ${schema}.child (id)
      );`);
    expect((await adapter.describe(table("child"))).foreignKeys).toEqual([
      { name: "fk_boss", fields: ["boss"], references: table("child"), referencedFields: ["id"] },
      { name: "fk_parent", fields: ["pb", "pa"], references: table("parent"), referencedFields: ["b", "a"] },
    ]);
    expect((await adapter.describe(table("parent"))).foreignKeys).toEqual([]);
  });

  it("lists databases, schemas, tables and views, and describes keys and indexes", async () => {
    await adapter.runQuery(`
      CREATE TABLE ${schema}.ix (id INT IDENTITY PRIMARY KEY, email NVARCHAR(100) UNIQUE, name NVARCHAR(50) NOT NULL, INDEX ix_name (name));
      GO
      CREATE VIEW ${schema}.v AS SELECT id FROM ${schema}.ix;`);
    const databases = (await adapter.listNamespaces()).map((n) => n.path[0]);
    expect(databases).toContain(server.database);
    expect(databases).not.toContain("msdb");
    const schemas = (await adapter.listNamespaces({ path: [server.database], kind: "database" })).map((n) => n.path[1]);
    expect(schemas).toEqual(expect.arrayContaining(["dbo", schema]));
    expect(schemas).not.toContain("sys");
    expect(schemas).not.toContain("db_owner");
    const objects = await adapter.listNamespaces({ path: [server.database, schema], kind: "schema" });
    expect(objects.map((o) => [o.path[2], o.kind])).toEqual([
      ["ix", "table"],
      ["v", "view"],
    ]);
    const info = await adapter.describe(table("ix"));
    expect(info.keyFields).toEqual(["id"]);
    expect(info.indexes?.[0]).toMatchObject({ fields: ["id"], unique: true, primary: true });
    expect(info.indexes).toEqual(expect.arrayContaining([expect.objectContaining({ name: "ix_name", fields: ["name"], unique: false })]));

    // Identity columns are filled in by the server; supplying one is explained.
    expect(await adapter.insert(table("ix"), [{ email: "a@x", name: "A" }])).toEqual({ affected: 1 });
    await expect(adapter.insert(table("ix"), [{ id: 5, name: "B" }])).rejects.toMatchObject({ code: "invalid-input", message: /IDENTITY/ });
    expect((await adapter.read({ path: [server.database, schema, "v"], kind: "view" }, { limit: 5 })).records).toEqual([{ id: 1 }]);
  });

  it("pages through and edits a table without a primary key", async () => {
    await adapter.runQuery(`CREATE TABLE ${schema}.nokey (code NVARCHAR(10), n INT, notes NTEXT)`);
    await adapter.runQuery(`INSERT INTO ${schema}.nokey (code, n) VALUES ${Array.from({ length: 25 }, (_, i) => `(N'c${i + 1}', ${i + 1})`).join(", ")}`);
    const seen: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = await adapter.read(table("nokey"), cursor ? { limit: 10, cursor } : { limit: 10 });
      seen.push(...page.records.map((r) => r["n"]));
      cursor = page.nextCursor;
    } while (cursor);
    // Without a key the rows are ordered by every column, so code's text order (c1, c10, …).
    expect(seen.sort((a, b) => Number(a) - Number(b))).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(await adapter.update(table("nokey"), { code: "c3" }, { n: 300 })).toEqual({ affected: 1 });
  });

  it("quotes names and passes values safely", async () => {
    await adapter.runQuery(`CREATE TABLE ${schema}.[we]]ird name] ([odd ]]col] NVARCHAR(200) PRIMARY KEY)`);
    const ref = table("we]ird name");
    const hostile = "'); DROP TABLE x; -- [%_] @p0";
    expect(await adapter.insert(ref, [{ "odd ]col": hostile }])).toEqual({ affected: 1 });
    expect((await adapter.read(ref, { limit: 5, filters: [{ field: "odd ]col", op: "contains", value: "drop TABLE" }] })).records).toEqual([{ "odd ]col": hostile }]);
    expect((await adapter.read(ref, { limit: 5, filters: [{ field: "odd ]col", op: "contains", value: "[%_]" }] })).records).toHaveLength(1);
    expect((await adapter.read(ref, { limit: 5, filters: [{ field: "odd ]col", op: "contains", value: "%x" }] })).records).toEqual([]);
  });

  it("names the change that failed and changes nothing; previews T-SQL", async () => {
    await adapter.runQuery(`CREATE TABLE ${schema}.e (id INT PRIMARY KEY, name NVARCHAR(20) UNIQUE NOT NULL); INSERT INTO ${schema}.e VALUES (1, N'a'), (2, N'b')`);
    const ref = table("e");
    await expect(adapter.applyChanges(ref, { updates: [{ key: { id: 2 }, changes: { name: "a" } }] })).rejects.toMatchObject({
      code: "constraint-violation",
      message: "Couldn't update the row with id = 2: A row with this key already exists.",
    });
    await expect(adapter.applyChanges(ref, { deletes: [{ id: 1 }], inserts: [{ id: 3 }] })).rejects.toMatchObject({
      code: "constraint-violation",
      message: `Couldn't insert new row 1: "name" can't be empty.`,
    });
    expect((await adapter.runQuery(`SELECT id FROM ${schema}.e ORDER BY id`)).results[0]?.records).toEqual([{ id: 1 }, { id: 2 }]);
    expect(await adapter.previewChanges(ref, { updates: [{ key: { id: 2 }, changes: { name: "it's" } }] })).toEqual([
      "BEGIN TRANSACTION;",
      `UPDATE [${server.database}].[${schema}].[e] SET [name] = N'it''s' WHERE [id] = 2;`,
      "COMMIT;",
    ]);
  });

  it("keeps read-only connections read-only, also in the query editor", async () => {
    await adapter.runQuery(`CREATE TABLE ${schema}.ro (id INT PRIMARY KEY)`);
    const ro = mssqlAdapter.create();
    await ro.connect(server.config({ readOnly: true }), server.password);
    try {
      await expect(ro.runQuery(`SELECT 1\nINSERT INTO ${schema}.ro VALUES (1)`)).rejects.toMatchObject({ code: "read-only" });
      await expect(ro.insert(table("ro"), [{ id: 2 }])).rejects.toMatchObject({ code: "read-only" });
      expect((await ro.runQuery(`SELECT COUNT(*) AS n FROM ${schema}.ro`)).results[0]?.records).toEqual([{ n: 0 }]);
    } finally {
      await ro.disconnect();
    }
  });
});
