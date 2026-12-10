import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mysqlAdapter, { MAX_QUERY_ROWS, MysqlAdapter } from "@tessera/adapter-mysql";
import type { ObjectRef } from "@tessera/core";
import { mysqlAvailable, startMysql, type MysqlFlavor, type MysqlServer } from "./servers/mysql.js";

/** Behaviour beyond the shared contract, for MySQL and MariaDB. */
export async function defineMysqlSpecifics(flavor: MysqlFlavor): Promise<void> {
  const available = await mysqlAvailable(flavor);

  describe.skipIf(!available)(`${flavor} adapter specifics`, () => {
    let server: MysqlServer;
    let adapter: MysqlAdapter;
    const db = "tessera_specific";
    const table = (name: string): ObjectRef => ({ path: [db, name], kind: "table" });

    beforeAll(async () => {
      server = await startMysql(flavor);
    });
    afterAll(() => server?.stop());
    beforeEach(async () => {
      adapter = mysqlAdapter.create() as MysqlAdapter;
      await adapter.connect(server.config(), server.password);
      await adapter.runQuery(`DROP DATABASE IF EXISTS ${db}; CREATE DATABASE ${db};`);
    });
    afterEach(() => adapter.disconnect());

    it("returns common types as exact, JSON-compatible values", async () => {
      await adapter.runQuery(`
        CREATE TABLE ${db}.types (
          id INT PRIMARY KEY, big BIGINT, small_big BIGINT, money DECIMAL(10,2), at DATETIME(3), day DATE,
          bytes VARBINARY(8), doc JSON, flag TINYINT(1), bits BIT(4), label ENUM('a','b'));
        INSERT INTO ${db}.types VALUES (1, 9007199254740993, 42, 12.30, '2026-12-01 10:15:30.123', '2026-12-01',
          0x0102FF, '{"a": [1, true, null]}', 1, b'1010', 'b');`);
      const [row] = (await adapter.read(table("types"), { limit: 1 })).records;
      expect(row).toMatchObject({
        big: "9007199254740993",
        small_big: 42,
        money: "12.30",
        at: "2026-12-01 10:15:30.123",
        day: "2026-12-01",
        bytes: "\\x0102ff",
        flag: 1,
        bits: "\\x0a",
        label: "b",
      });
      // MySQL has a real JSON type; MariaDB's JSON is text with a check.
      expect(typeof row?.["doc"] === "string" ? JSON.parse(row["doc"] as string) : row?.["doc"]).toEqual({ a: [1, true, null] });
      expect(JSON.parse(JSON.stringify(row))).toEqual(row);
    });

    it("returns every statement's result, renames repeated columns and caps huge results", async () => {
      const { results } = await adapter.runQuery(`CREATE TABLE ${db}.t (x INT); INSERT INTO ${db}.t VALUES (1), (2); SELECT 1 AS a, 2 AS a;`);
      expect(results).toHaveLength(3);
      expect(results[1]).toMatchObject({ affected: 2, records: [] });
      expect(results[2]?.records).toEqual([{ a: 1, a_2: 2 }]);

      // 100,000 rows from a cross join of digits (works on both servers, unlike recursive CTEs).
      const digits = "(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)";
      const big = await adapter.runQuery(
        `SELECT a.d + 10 * b.d + 100 * c.d + 1000 * e.d + 10000 * f.d AS n FROM ${digits} a, ${digits} b, ${digits} c, ${digits} e, ${digits} f LIMIT ${MAX_QUERY_ROWS + 5}`,
      );
      expect(big.results[0]).toMatchObject({ truncated: true });
      expect(big.results[0]?.records).toHaveLength(MAX_QUERY_ROWS);
    });

    it("keeps the query editor's session between runs", async () => {
      await adapter.runQuery(`CREATE TABLE ${db}.s (x INT) ENGINE=InnoDB`);
      await adapter.runQuery("START TRANSACTION");
      await adapter.runQuery(`INSERT INTO ${db}.s VALUES (1)`);
      await adapter.runQuery("ROLLBACK");
      expect((await adapter.runQuery(`SELECT COUNT(*) AS n FROM ${db}.s`)).results[0]?.records).toEqual([{ n: 0 }]);
      await adapter.runQuery("SET @tessera_v = 7");
      expect((await adapter.runQuery("SELECT @tessera_v AS v")).results[0]?.records).toEqual([{ v: 7 }]);
    });

    it("describes foreign keys, in column order", async () => {
      await adapter.runQuery(`
        CREATE TABLE ${db}.parent (a INT, b INT, PRIMARY KEY (b, a));
        CREATE TABLE ${db}.child (
          id INT PRIMARY KEY, pb INT, pa INT, boss INT,
          CONSTRAINT fk_parent FOREIGN KEY (pb, pa) REFERENCES ${db}.parent (b, a),
          CONSTRAINT fk_boss FOREIGN KEY (boss) REFERENCES ${db}.child (id)
        );`);
      expect((await adapter.describe(table("child"))).foreignKeys).toEqual([
        { name: "fk_boss", fields: ["boss"], references: table("child"), referencedFields: ["id"] },
        { name: "fk_parent", fields: ["pb", "pa"], references: table("parent"), referencedFields: ["b", "a"] },
      ]);
      expect((await adapter.describe(table("parent"))).foreignKeys).toEqual([]);
    });

    it("lists databases (without system ones), tables and views, and describes indexes", async () => {
      await adapter.runQuery(`
        CREATE TABLE ${db}.ix (id INT PRIMARY KEY, email VARCHAR(100) UNIQUE, name VARCHAR(50), INDEX ix_name (name));
        CREATE VIEW ${db}.v AS SELECT id FROM ${db}.ix;`);
      const databases = (await adapter.listNamespaces()).map((n) => n.path[0]);
      expect(databases).toContain(db);
      expect(databases).not.toContain("mysql");
      expect(databases).not.toContain("information_schema");
      const objects = await adapter.listNamespaces({ path: [db], kind: "database" });
      expect(objects.map((o) => [o.path[1], o.kind])).toEqual([
        ["ix", "table"],
        ["v", "view"],
      ]);
      const info = await adapter.describe(table("ix"));
      expect(info.keyFields).toEqual(["id"]);
      expect(info.indexes).toEqual(
        expect.arrayContaining([
          { name: "PRIMARY", fields: ["id"], unique: true, primary: true },
          { name: "email", fields: ["email"], unique: true, primary: false },
          { name: "ix_name", fields: ["name"], unique: false, primary: false },
        ]),
      );
      expect((await adapter.read({ path: [db, "v"], kind: "view" }, { limit: 5 })).records).toEqual([]);
    });

    it("pages through and edits a table without a primary key", async () => {
      await adapter.runQuery(`CREATE TABLE ${db}.nokey (code VARCHAR(10), n INT)`);
      await adapter.runQuery(`INSERT INTO ${db}.nokey VALUES ${Array.from({ length: 25 }, (_, i) => `('c${i + 1}', ${i + 1})`).join(", ")}`);
      const ref = table("nokey");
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

    it("quotes names and passes values safely", async () => {
      await adapter.runQuery(`CREATE TABLE ${db}.\`we\`\`ird name\` (\`odd \`\`col\`\`\` VARCHAR(200) PRIMARY KEY)`);
      const ref = table("we`ird name");
      const hostile = "'); DROP TABLE tessera_specific.`we``ird name`; -- \\";
      expect(await adapter.insert(ref, [{ "odd `col`": hostile }])).toEqual({ affected: 1 });
      const page = await adapter.read(ref, { limit: 5, filters: [{ field: "odd `col`", op: "contains", value: "drop TABLE" }] });
      expect(page.records).toEqual([{ "odd `col`": hostile }]);
      expect((await adapter.read(ref, { limit: 5, filters: [{ field: "odd `col`", op: "contains", value: "%" }] })).records).toEqual([]);
      expect((await adapter.read(ref, { limit: 5, filters: [{ field: "odd `col`", op: "contains", value: "-- \\" }] })).records).toHaveLength(1);
    });

    it("applies staged edits, counting matched rows, and names the change that failed", async () => {
      await adapter.runQuery(`CREATE TABLE ${db}.e (id INT PRIMARY KEY, name VARCHAR(20) UNIQUE, doc JSON)`);
      await adapter.runQuery(`INSERT INTO ${db}.e VALUES (1, 'a', NULL), (2, 'b', NULL)`);
      const ref = table("e");
      // Setting a value to what it already is still "updates" the row (FOUND_ROWS), so it isn't reported as gone.
      expect(await adapter.applyChanges(ref, { updates: [{ key: { id: 1 }, changes: { name: "a", doc: ["x", { y: 1 }] } }] })).toEqual({
        deleted: 0,
        updated: 1,
        inserted: 0,
      });
      await expect(adapter.applyChanges(ref, { updates: [{ key: { id: 2 }, changes: { name: "a" } }] })).rejects.toMatchObject({
        code: "constraint-violation",
        message: "Couldn't update the row with id = 2: A row with this key already exists.",
      });
      const preview = await adapter.previewChanges(ref, { updates: [{ key: { id: 2 }, changes: { name: "it's" } }] });
      expect(preview).toEqual(["START TRANSACTION;", "UPDATE `tessera_specific`.`e` SET `name` = 'it\\'s' WHERE `id` = 2;", "COMMIT;"]);
    });

    it("opens read-only sessions on read-only connections, so the server refuses writes too", async () => {
      await adapter.runQuery(`CREATE TABLE ${db}.ro (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const ro = mysqlAdapter.create();
      await ro.connect(server.config({ readOnly: true }), server.password);
      try {
        await expect(ro.runQuery(`INSERT INTO ${db}.ro VALUES (1)`)).rejects.toMatchObject({ code: "read-only" });
        await expect(ro.insert(table("ro"), [{ id: 2 }])).rejects.toMatchObject({ code: "read-only" });
        expect((await ro.runQuery(`SELECT COUNT(*) AS n FROM ${db}.ro`)).results[0]?.records).toEqual([{ n: 0 }]);
      } finally {
        await ro.disconnect();
      }
    });

    it("never lets the server read files from this computer", async () => {
      await adapter.runQuery(`CREATE TABLE ${db}.f (line TEXT)`);
      await expect(adapter.runQuery(`LOAD DATA LOCAL INFILE '/etc/hosts' INTO TABLE ${db}.f`)).rejects.toMatchObject({ code: "query-failed" });
    });
  });
}
