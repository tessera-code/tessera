import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import postgres, { FAILED_TRANSACTION, MAX_QUERY_ROWS, PostgresAdapter } from "@tessera/adapter-postgres";
import type { ObjectRef } from "@tessera/core";
import { postgresAvailable, startPostgres, type PostgresServer } from "../src/servers/postgres.js";

// Behaviour beyond the shared contract: Postgres types, the query editor's
// session, browsing details, and SQL safety.
const available = await postgresAvailable();

describe.skipIf(!available)("postgres adapter specifics", () => {
  let server: PostgresServer;
  let adapter: PostgresAdapter;
  const table = (name: string, schema = "public"): ObjectRef => ({ path: [server.database, schema, name], kind: "table" });

  beforeAll(async () => {
    server = await startPostgres();
  });
  afterAll(() => server?.stop());
  beforeEach(async () => {
    adapter = postgres.create() as PostgresAdapter;
    await adapter.connect(server.config(), server.password);
    await adapter.runQuery("DROP SCHEMA IF EXISTS tessera_specific CASCADE; CREATE SCHEMA tessera_specific;");
  });
  afterEach(() => adapter.disconnect());

  it("returns every common type as exact, JSON-compatible values", async () => {
    await adapter.runQuery(`
      CREATE TABLE tessera_specific.types (
        id int PRIMARY KEY, big bigint, small_big bigint, money numeric(10,2), at timestamptz, day date,
        bytes bytea, doc jsonb, tags text[], times timestamp[], uid uuid, flag boolean);
      INSERT INTO tessera_specific.types VALUES (
        1, 9007199254740993, 42, 12.30, '2026-12-01 10:15:30.123456+00', '2026-12-01',
        '\\x0102ff', '{"a": [1, true, null]}', '{x,"y z"}', '{"2026-01-01 00:00:00"}',
        '6f1c2c7e-8d1b-4f6a-9b0e-2a7c1d3e4f5a', true);`);
    const [row] = (await adapter.read(table("types", "tessera_specific"), { limit: 1 })).records;
    expect(row).toMatchObject({
      big: "9007199254740993",
      small_big: 42,
      money: "12.30",
      day: "2026-12-01",
      bytes: "\\x0102ff",
      doc: { a: [1, true, null] },
      tags: ["x", "y z"],
      times: ["2026-01-01 00:00:00"],
      uid: "6f1c2c7e-8d1b-4f6a-9b0e-2a7c1d3e4f5a",
      flag: true,
    });
    expect(row?.["at"]).toMatch(/^2026-12-01 \d\d:15:30\.123456/);
    expect(JSON.parse(JSON.stringify(row))).toEqual(row);
  });

  it("returns every statement's result, renames repeated columns and caps huge results", async () => {
    const { results } = await adapter.runQuery(
      `CREATE TABLE tessera_specific.t (x int); INSERT INTO tessera_specific.t VALUES (1), (2); SELECT 1 AS a, 2 AS a;`,
    );
    expect(results).toHaveLength(3);
    expect(results[1]).toMatchObject({ affected: 2, records: [] });
    expect(results[2]?.fields.map((f) => [f.name, f.type])).toEqual([
      ["a", "integer"],
      ["a_2", "integer"],
    ]);
    expect(results[2]?.records).toEqual([{ a: 1, a_2: 2 }]);

    const big = await adapter.runQuery(`SELECT g FROM generate_series(1, ${MAX_QUERY_ROWS + 5}) AS g`);
    expect(big.results[0]).toMatchObject({ truncated: true });
    expect(big.results[0]?.records).toHaveLength(MAX_QUERY_ROWS);
  });

  it("keeps the query editor's session between runs, like psql", async () => {
    await adapter.runQuery("CREATE TABLE tessera_specific.s (x int)");
    await adapter.runQuery("BEGIN");
    await adapter.runQuery("INSERT INTO tessera_specific.s VALUES (1)");
    await adapter.runQuery("ROLLBACK");
    expect((await adapter.runQuery("SELECT count(*)::int AS n FROM tessera_specific.s")).results[0]?.records).toEqual([{ n: 0 }]);

    await adapter.runQuery("CREATE TEMP TABLE scratch AS SELECT 7 AS v");
    expect((await adapter.runQuery("SELECT v FROM scratch")).results[0]?.records).toEqual([{ v: 7 }]);
  });

  it("says how to get out of a transaction an error left failed", async () => {
    // A script whose BEGIN ran but whose COMMIT didn't, as when a migration script fails halfway.
    const failed = adapter.runQuery("BEGIN; CREATE TABLE tessera_specific.half (x int); SELECT 1 / 0; COMMIT;");
    await expect(failed).rejects.toMatchObject({ code: "query-failed", detail: expect.stringContaining(FAILED_TRANSACTION) });
    await expect(adapter.runQuery("SELECT 1")).rejects.toMatchObject({ detail: expect.stringContaining("Run ROLLBACK") });
    await adapter.runQuery("ROLLBACK");
    expect((await adapter.runQuery("SELECT to_regclass('tessera_specific.half') IS NULL AS gone")).results[0]?.records).toEqual([{ gone: true }]);
    // Outside a transaction, errors don't mention one.
    const plain = await adapter.runQuery("SELECT 1 / 0").catch((err: unknown) => err);
    expect(plain).toMatchObject({ code: "query-failed" });
    expect((plain as { detail?: string }).detail ?? "").not.toContain("ROLLBACK");
  });

  it("describes indexes and counts rows after ANALYZE", async () => {
    await adapter.runQuery(`
      CREATE TABLE tessera_specific.ix (id int PRIMARY KEY, email text UNIQUE, name text);
      CREATE INDEX ix_lower_name ON tessera_specific.ix (lower(name));
      INSERT INTO tessera_specific.ix SELECT g, 'u' || g || '@x', 'n' || g FROM generate_series(1, 50) g;
      ANALYZE tessera_specific.ix;`);
    const info = await adapter.describe(table("ix", "tessera_specific"));
    expect(info.approximateCount).toBe(50);
    expect(info.indexes).toEqual([
      { name: "ix_pkey", fields: ["id"], unique: true, primary: true },
      { name: "ix_email_key", fields: ["email"], unique: true, primary: false },
      { name: "ix_lower_name", fields: ["lower(name)"], unique: false, primary: false },
    ]);
  });

  it("describes foreign keys, in column order, across schemas and to partitioned tables", async () => {
    await adapter.runQuery(`
      CREATE TABLE tessera_specific.parent (a int, b int, PRIMARY KEY (a, b));
      CREATE TABLE tessera_specific.events (at date, id int, PRIMARY KEY (at, id)) PARTITION BY RANGE (at);
      CREATE TABLE tessera_specific.events_2026 PARTITION OF tessera_specific.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
      CREATE TABLE public.tessera_owner (id int PRIMARY KEY);
      CREATE TABLE tessera_specific.child (
        id int PRIMARY KEY, pb int, pa int, boss int, owner int, event_at date, event_id int,
        CONSTRAINT fk_parent FOREIGN KEY (pb, pa) REFERENCES tessera_specific.parent (b, a),
        CONSTRAINT fk_boss FOREIGN KEY (boss) REFERENCES tessera_specific.child (id),
        CONSTRAINT fk_owner FOREIGN KEY (owner) REFERENCES public.tessera_owner (id),
        CONSTRAINT fk_event FOREIGN KEY (event_at, event_id) REFERENCES tessera_specific.events (at, id)
      );`);
    try {
      const s = (name: string) => table(name, "tessera_specific");
      expect((await adapter.describe(s("child"))).foreignKeys).toEqual([
        { name: "fk_boss", fields: ["boss"], references: s("child"), referencedFields: ["id"] },
        { name: "fk_event", fields: ["event_at", "event_id"], references: s("events"), referencedFields: ["at", "id"] },
        { name: "fk_owner", fields: ["owner"], references: table("tessera_owner"), referencedFields: ["id"] },
        { name: "fk_parent", fields: ["pb", "pa"], references: s("parent"), referencedFields: ["b", "a"] },
      ]);
      expect((await adapter.describe(s("parent"))).foreignKeys).toEqual([]);
    } finally {
      await adapter.runQuery("DROP TABLE public.tessera_owner CASCADE");
    }
  });

  it("lists user schemas only, and views as views that can be read", async () => {
    await adapter.runQuery(`
      CREATE TABLE tessera_specific.base (id int PRIMARY KEY, v text);
      INSERT INTO tessera_specific.base SELECT g, 'v' || g FROM generate_series(1, 30) g;
      CREATE VIEW tessera_specific.evens AS SELECT * FROM tessera_specific.base WHERE id % 2 = 0;`);
    const schemas = (await adapter.listNamespaces({ path: [server.database], kind: "database" })).map((n) => n.path[1]);
    expect(schemas).toContain("tessera_specific");
    expect(schemas).not.toContain("pg_catalog");
    expect(schemas).not.toContain("information_schema");

    const objects = await adapter.listNamespaces({ path: [server.database, "tessera_specific"], kind: "schema" });
    expect(objects.map((o) => [o.path[2], o.kind])).toEqual([
      ["base", "table"],
      ["evens", "view"],
    ]);

    const view: ObjectRef = { path: [server.database, "tessera_specific", "evens"], kind: "view" };
    const first = await adapter.read(view, { limit: 10 });
    const second = await adapter.read(view, { limit: 10, cursor: first.nextCursor! });
    expect([...first.records, ...second.records].map((r) => r["id"])).toEqual([2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30]);
  });

  it("pages through and edits a table without a primary key", async () => {
    await adapter.runQuery(`
      CREATE TABLE tessera_specific.nokey (code text, n int);
      INSERT INTO tessera_specific.nokey SELECT 'c' || g, g FROM generate_series(1, 25) g;`);
    const ref = table("nokey", "tessera_specific");
    expect((await adapter.describe(ref)).keyFields).toEqual([]);
    const seen: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = await adapter.read(ref, cursor ? { limit: 10, cursor } : { limit: 10 });
      seen.push(...page.records.map((r) => r["n"]));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen.sort((a, b) => Number(a) - Number(b))).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(await adapter.update(ref, { code: "c3" }, { n: 300 })).toEqual({ affected: 1 });
  });

  it("quotes names and passes values as parameters", async () => {
    await adapter.runQuery(`CREATE TABLE tessera_specific."we""ird name" ("odd ""col""" text PRIMARY KEY)`);
    const ref = table('we"ird name', "tessera_specific");
    const hostile = "'); DROP TABLE tessera_specific.\"we\"\"ird name\"; --";
    expect(await adapter.insert(ref, [{ 'odd "col"': hostile }])).toEqual({ affected: 1 });
    const page = await adapter.read(ref, { limit: 5, filters: [{ field: 'odd "col"', op: "contains", value: "drop TABLE" }] });
    expect(page.records).toEqual([{ 'odd "col"': hostile }]);
    expect((await adapter.read(ref, { limit: 5, filters: [{ field: 'odd "col"', op: "contains", value: "%" }] })).records).toEqual([]);
  });

  it("opens other databases on the server on demand", async () => {
    await adapter.runQuery("DROP DATABASE IF EXISTS tessera_other");
    await adapter.runQuery("CREATE DATABASE tessera_other");
    try {
      const databases = (await adapter.listNamespaces()).map((n) => n.path[0]);
      expect(databases).toEqual(expect.arrayContaining([server.database, "tessera_other"]));
      const schemas = await adapter.listNamespaces({ path: ["tessera_other"], kind: "database" });
      expect(schemas.map((s) => s.path)).toContainEqual(["tessera_other", "public"]);
    } finally {
      await adapter.disconnect();
      const admin = postgres.create();
      await admin.connect(server.config(), server.password);
      await admin.runQuery("DROP DATABASE IF EXISTS tessera_other WITH (FORCE)");
      await admin.disconnect();
    }
  });

  it("explains an SSL mismatch", async () => {
    const other = postgres.create();
    await expect(other.connect(server.config({ options: { sslMode: "require" } }), server.password)).rejects.toMatchObject({
      code: "unreachable",
      message: expect.stringMatching(/SSL/),
    });
  });

  it("maps type and not-null errors on writes", async () => {
    await adapter.runQuery("CREATE TABLE tessera_specific.w (id int PRIMARY KEY, name text NOT NULL)");
    const ref = table("w", "tessera_specific");
    await expect(adapter.insert(ref, [{ id: "not a number", name: "x" }])).rejects.toMatchObject({ code: "invalid-input" });
    await expect(adapter.insert(ref, [{ id: 1 }])).rejects.toMatchObject({ code: "constraint-violation", message: '"name" can\'t be empty.' });
  });

  it("applies staged edits to JSON columns and names the change that failed", async () => {
    await adapter.runQuery("CREATE TABLE tessera_specific.e (id int PRIMARY KEY, doc jsonb, name text UNIQUE)");
    await adapter.runQuery("INSERT INTO tessera_specific.e VALUES (1, '{}', 'a'), (2, NULL, 'b')");
    const ref = table("e", "tessera_specific");
    expect(
      await adapter.applyChanges(ref, { updates: [{ key: { id: 1 }, changes: { doc: ["x", { y: 1 }] } }], inserts: [{ id: 3, doc: { z: [1, 2] } }] }),
    ).toEqual({ deleted: 0, updated: 1, inserted: 1 });
    const rows = (await adapter.read(ref, { limit: 10 })).records;
    expect(rows.map((r) => r["doc"])).toEqual([["x", { y: 1 }], null, { z: [1, 2] }]);

    await expect(adapter.applyChanges(ref, { updates: [{ key: { id: 2 }, changes: { name: "a" } }] })).rejects.toMatchObject({
      code: "constraint-violation",
      message: "Couldn't update the row with id = 2: A row with this key already exists.",
    });
    const preview = await adapter.previewChanges(ref, { updates: [{ key: { id: 2 }, changes: { doc: { q: "it's" } } }] });
    expect(preview).toEqual(["BEGIN;", `UPDATE "tessera_specific"."e" SET "doc" = '{"q":"it''s"}' WHERE "id" = 2;`, "COMMIT;"]);
  });

  it("opens read-only sessions on read-only connections, so the server refuses writes too", async () => {
    await adapter.runQuery("CREATE TABLE tessera_specific.ro (id int PRIMARY KEY)");
    const ro = postgres.create();
    await ro.connect({ ...server.config(), readOnly: true }, server.password);
    try {
      await expect(ro.runQuery("INSERT INTO tessera_specific.ro VALUES (1)")).rejects.toMatchObject({ code: "read-only" });
      await expect(ro.insert(table("ro", "tessera_specific"), [{ id: 2 }])).rejects.toMatchObject({ code: "read-only" });
      expect((await ro.runQuery("SELECT count(*)::int AS n FROM tessera_specific.ro")).results[0]?.records).toEqual([{ n: 0 }]);
    } finally {
      await ro.disconnect();
    }
  });
});
