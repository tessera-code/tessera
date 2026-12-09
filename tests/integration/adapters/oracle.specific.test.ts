import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import oracleAdapter, { OracleAdapter } from "@tessera/adapter-oracle";
import type { ObjectRef } from "@tessera/core";
import { oracleAvailable, startOracle, type OracleServer } from "../src/servers/oracle.js";

const available = await oracleAvailable();

/** Behaviour beyond the shared contract. */
describe.skipIf(!available)("oracle adapter specifics", () => {
  let server: OracleServer;
  let adapter: OracleAdapter;
  const table = (name: string): ObjectRef => ({ path: [server.schema, name], kind: "table" });
  const prefix = "TS_";

  beforeAll(async () => {
    server = await startOracle();
  });
  afterAll(() => server?.stop());
  beforeEach(async () => {
    adapter = oracleAdapter.create() as OracleAdapter;
    await adapter.connect(server.config(), server.password);
    // Drop this suite's tables and views, so each test starts clean.
    await adapter.runQuery(`
      BEGIN
        FOR o IN (SELECT object_name, object_type FROM user_objects WHERE object_name LIKE '${prefix}%' AND object_type IN ('TABLE', 'VIEW')) LOOP
          EXECUTE IMMEDIATE 'DROP ' || o.object_type || ' "' || o.object_name || '"' || CASE WHEN o.object_type = 'TABLE' THEN ' CASCADE CONSTRAINTS PURGE' END;
        END LOOP;
      END;`);
  });
  afterEach(() => adapter.disconnect());

  it("returns values exactly, as JSON-compatible data", async () => {
    await adapter.runQuery(`
      CREATE TABLE TS_TYPES (
        ID NUMBER(10) PRIMARY KEY, BIG NUMBER(19), WIDE NUMBER(38,4), PRICE NUMBER(10,2), ANYNUM NUMBER, DBL BINARY_DOUBLE,
        DAY DATE, AT TIMESTAMP(6), ZONED TIMESTAMP(3) WITH TIME ZONE, BYTES RAW(8), DOC CLOB, BLOBBY BLOB, TXT NVARCHAR2(20), FLAG BOOLEAN);
      INSERT INTO TS_TYPES VALUES (1, 9007199254740993, 12345678901234567890.1234, 12.30, -0.5, 1.5,
        TIMESTAMP '2026-12-01 10:15:30', TIMESTAMP '2026-12-01 10:15:30.123456', TIMESTAMP '2026-12-01 10:15:30.123 +02:00',
        HEXTORAW('0102FF'), 'long text', HEXTORAW('CAFE'), N'Grüße ✓', TRUE);`);
    const page = await adapter.read(table("TS_TYPES"), { limit: 1 });
    expect(page.records[0]).toEqual({
      ID: 1,
      BIG: "9007199254740993",
      WIDE: "12345678901234567890.1234",
      PRICE: 12.3,
      ANYNUM: -0.5,
      DBL: 1.5,
      DAY: "2026-12-01 10:15:30",
      AT: "2026-12-01 10:15:30.123456",
      ZONED: "2026-12-01 10:15:30.123 +02:00",
      BYTES: "\\x0102ff",
      DOC: "long text",
      BLOBBY: "\\xcafe",
      TXT: "Grüße ✓",
      FLAG: true,
    });
    expect(page.fields.map((f) => f.type)).toEqual([
      "NUMBER(10)",
      "NUMBER(19)",
      "NUMBER(38,4)",
      "NUMBER(10,2)",
      "NUMBER",
      "BINARY_DOUBLE",
      "DATE",
      "TIMESTAMP(6)",
      "TIMESTAMP(3) WITH TIME ZONE",
      "RAW(8)",
      "CLOB",
      "BLOB",
      "NVARCHAR2(20)",
      "BOOLEAN",
    ]);
    expect(JSON.parse(JSON.stringify(page.records))).toEqual(page.records);

    // Values written as the grid shows them go back in exactly.
    expect(await adapter.update(table("TS_TYPES"), { ID: 1 }, { DAY: "2027-01-02 03:04:05", AT: "2027-01-02 03:04:05.000001", WIDE: "1.0001", BYTES: "\\x0a" })).toEqual({ affected: 1 });
    expect((await adapter.read(table("TS_TYPES"), { limit: 1 })).records[0]).toMatchObject({ DAY: "2027-01-02 03:04:05", AT: "2027-01-02 03:04:05.000001", WIDE: 1.0001, BYTES: "\\x0a" });
  });

  it("runs SQL and PL/SQL, with every result, row count and DBMS_OUTPUT line in order", async () => {
    const { results } = await adapter.runQuery(`
      CREATE TABLE TS_T (X NUMBER);
      INSERT INTO TS_T SELECT LEVEL FROM dual CONNECT BY LEVEL <= 2;
      SELECT 1 AS A, 2 AS A FROM dual;
      DECLARE c SYS_REFCURSOR;
      BEGIN
        DBMS_OUTPUT.PUT_LINE('hello');
        OPEN c FOR SELECT X FROM TS_T ORDER BY X;
        DBMS_SQL.RETURN_RESULT(c);
        UPDATE TS_T SET X = X * 10;
        DBMS_OUTPUT.PUT_LINE('updated ' || SQL%ROWCOUNT);
      END;
      /
      SELECT q'[it's]' AS Q, SUM(X) AS TOTAL FROM TS_T
      /`);
    expect(results.map((r) => (r.fields.length ? r.records : r.affected))).toEqual([
      2,
      [{ A: 1, A_1: 2 }], // oracledb names a repeated column A_1
      [{ X: 1 }, { X: 2 }],
      [{ DBMS_OUTPUT: "hello" }, { DBMS_OUTPUT: "updated 2" }],
      [{ Q: "it's", TOTAL: 30 }],
    ]);
  });

  it("commits each statement, unless SET TRANSACTION starts a transaction", async () => {
    await adapter.runQuery("CREATE TABLE TS_S (X NUMBER PRIMARY KEY)");
    await adapter.runQuery("INSERT INTO TS_S VALUES (1)");
    // Committed: other sessions (here, the grid's) see it.
    expect((await adapter.read(table("TS_S"), { limit: 5 })).records).toEqual([{ X: 1 }]);
    await adapter.runQuery("SET TRANSACTION NAME 'try'");
    await adapter.runQuery("INSERT INTO TS_S VALUES (2)");
    expect((await adapter.runQuery("SELECT COUNT(*) AS N FROM TS_S")).results[0]?.records).toEqual([{ N: 2 }]);
    await adapter.runQuery("ROLLBACK");
    expect((await adapter.runQuery("SELECT COUNT(*) AS N FROM TS_S")).results[0]?.records).toEqual([{ N: 1 }]);
    // The session's settings last between runs.
    await adapter.runQuery("ALTER SESSION SET NLS_DATE_FORMAT = 'DD.MM.YYYY'");
    expect((await adapter.runQuery("SELECT TO_CHAR(DATE '2026-12-01') AS D FROM dual")).results[0]?.records).toEqual([{ D: "01.12.2026" }]);
  });

  it("describes foreign keys, each column with the one it refers to", async () => {
    await adapter.runQuery(`
      CREATE TABLE TS_PARENT (A NUMBER, B NUMBER, CONSTRAINT TS_PARENT_PK PRIMARY KEY (A, B));
      CREATE TABLE TS_CHILD (
        ID NUMBER PRIMARY KEY, PB NUMBER, PA NUMBER, BOSS NUMBER,
        CONSTRAINT TS_FK_PARENT FOREIGN KEY (PB, PA) REFERENCES TS_PARENT (B, A),
        CONSTRAINT TS_FK_BOSS FOREIGN KEY (BOSS) REFERENCES TS_CHILD (ID)
      );`);
    expect((await adapter.describe(table("TS_CHILD"))).foreignKeys).toEqual([
      { name: "TS_FK_BOSS", fields: ["BOSS"], references: table("TS_CHILD"), referencedFields: ["ID"] },
      // Oracle keeps a key's columns in the order of the key it refers to, not as declared.
      { name: "TS_FK_PARENT", fields: ["PA", "PB"], references: table("TS_PARENT"), referencedFields: ["A", "B"] },
    ]);
    expect((await adapter.describe(table("TS_PARENT"))).foreignKeys).toEqual([]);
  });

  it("lists schemas, tables and views, and describes keys and indexes", async () => {
    await adapter.runQuery(`
      CREATE TABLE TS_IX (ID NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, EMAIL VARCHAR2(100) UNIQUE, NAME VARCHAR2(50) NOT NULL);
      CREATE INDEX TS_IX_NAME ON TS_IX (NAME);
      CREATE VIEW TS_V AS SELECT ID FROM TS_IX;`);
    const schemas = (await adapter.listNamespaces()).map((n) => n.path[0]);
    expect(schemas[0]).toBe(server.schema);
    expect(schemas).not.toContain("SYS");
    expect(schemas).not.toContain("SYSTEM");
    const objects = (await adapter.listNamespaces({ path: [server.schema], kind: "schema" })).filter((o) => o.path[1]!.startsWith(prefix));
    expect(objects.map((o) => [o.path[1], o.kind])).toEqual([
      ["TS_IX", "table"],
      ["TS_V", "view"],
    ]);
    const info = await adapter.describe(table("TS_IX"));
    expect(info.keyFields).toEqual(["ID"]);
    expect(info.indexes?.[0]).toMatchObject({ fields: ["ID"], unique: true, primary: true });
    expect(info.indexes).toEqual(expect.arrayContaining([expect.objectContaining({ name: "TS_IX_NAME", fields: ["NAME"], unique: false })]));

    // Identity columns are filled in by the database; supplying one is explained.
    expect(await adapter.insert(table("TS_IX"), [{ EMAIL: "a@x", NAME: "A" }])).toEqual({ affected: 1 });
    await expect(adapter.insert(table("TS_IX"), [{ ID: 5, NAME: "B" }])).rejects.toMatchObject({ code: "invalid-input", message: /filled in by the database/ });
    expect((await adapter.read({ path: [server.schema, "TS_V"], kind: "view" }, { limit: 5 })).records).toEqual([{ ID: 1 }]);
  });

  it("pages through and edits a table without a primary key by ROWID", async () => {
    await adapter.runQuery(`CREATE TABLE TS_NOKEY (CODE VARCHAR2(10), N NUMBER, NOTES CLOB)`);
    await adapter.runQuery(`INSERT INTO TS_NOKEY (CODE, N) SELECT 'c' || LEVEL, LEVEL FROM dual CONNECT BY LEVEL <= 25`);
    const info = await adapter.describe(table("TS_NOKEY"));
    expect(info.keyFields).toEqual(["ROWID"]);
    const seen: unknown[] = [];
    let cursor: string | undefined;
    let rowid: unknown;
    do {
      const page = await adapter.read(table("TS_NOKEY"), cursor ? { limit: 10, cursor } : { limit: 10 });
      seen.push(...page.records.map((r) => r["N"]));
      rowid ??= page.records.find((r) => r["CODE"] === "c3")?.["ROWID"];
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen.sort((a, b) => Number(a) - Number(b))).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(rowid).toEqual(expect.any(String));
    expect(await adapter.applyChanges(table("TS_NOKEY"), { updates: [{ key: { ROWID: rowid as string }, changes: { N: 300, NOTES: "x" } }] })).toEqual({
      deleted: 0,
      updated: 1,
      inserted: 0,
    });
    expect((await adapter.read(table("TS_NOKEY"), { limit: 5, filters: [{ field: "N", op: "eq", value: 300 }] })).records[0]).toMatchObject({ CODE: "c3", NOTES: "x" });
  });

  it("quotes names and passes values safely", async () => {
    await adapter.runQuery(`CREATE TABLE "TS_we ird name" ("odd col" VARCHAR2(200) PRIMARY KEY)`);
    const ref = table("TS_we ird name");
    const hostile = "'); DROP TABLE x; -- [%_] :p0 \\";
    expect(await adapter.insert(ref, [{ "odd col": hostile }])).toEqual({ affected: 1 });
    expect((await adapter.read(ref, { limit: 5, filters: [{ field: "odd col", op: "contains", value: "drop TABLE" }] })).records).toEqual([{ "odd col": hostile }]);
    expect((await adapter.read(ref, { limit: 5, filters: [{ field: "odd col", op: "contains", value: "[%_] :p0 \\" }] })).records).toHaveLength(1);
    expect((await adapter.read(ref, { limit: 5, filters: [{ field: "odd col", op: "contains", value: "%x" }] })).records).toEqual([]);
  });

  it("names the change that failed and changes nothing; previews SQL", async () => {
    await adapter.runQuery(`CREATE TABLE TS_E (ID NUMBER PRIMARY KEY, NAME VARCHAR2(20) UNIQUE NOT NULL); INSERT INTO TS_E VALUES (1, 'a'); INSERT INTO TS_E VALUES (2, 'b')`);
    const ref = table("TS_E");
    await expect(adapter.applyChanges(ref, { updates: [{ key: { ID: 2 }, changes: { NAME: "a" } }] })).rejects.toMatchObject({
      code: "constraint-violation",
      message: "Couldn't update the row with ID = 2: A row with this key already exists.",
    });
    await expect(adapter.applyChanges(ref, { deletes: [{ ID: 1 }], inserts: [{ ID: 3 }] })).rejects.toMatchObject({
      code: "constraint-violation",
      message: `Couldn't insert new row 1: "NAME" can't be empty.`,
    });
    expect((await adapter.runQuery(`SELECT ID FROM TS_E ORDER BY ID`)).results[0]?.records).toEqual([{ ID: 1 }, { ID: 2 }]);
    expect(await adapter.previewChanges(ref, { updates: [{ key: { ID: 2 }, changes: { NAME: "it's" } }] })).toEqual([
      `UPDATE "${server.schema}"."TS_E" SET "NAME" = 'it''s' WHERE "ID" = 2;`,
      "COMMIT;",
    ]);
  });

  it("keeps read-only connections read-only, also in the query editor", async () => {
    await adapter.runQuery(`CREATE TABLE TS_RO (ID NUMBER PRIMARY KEY)`);
    const ro = oracleAdapter.create();
    await ro.connect(server.config({ readOnly: true }), server.password);
    try {
      await expect(ro.runQuery(`SELECT 1 FROM dual;\nINSERT INTO TS_RO VALUES (1)`)).rejects.toMatchObject({ code: "read-only" });
      await expect(ro.runQuery(`BEGIN NULL; END;`)).rejects.toMatchObject({ code: "read-only" });
      await expect(ro.insert(table("TS_RO"), [{ ID: 2 }])).rejects.toMatchObject({ code: "read-only" });
      expect((await ro.runQuery(`SELECT COUNT(*) AS N FROM TS_RO`)).results[0]?.records).toEqual([{ N: 0 }]);
    } finally {
      await ro.disconnect();
    }
  });
});
