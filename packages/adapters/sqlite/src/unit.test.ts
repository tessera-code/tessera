import { describe, expect, it } from "vitest";
import type { ConnectionConfig, FieldInfo } from "@tessera/core";
import { mapSqliteError, type ErrorContext } from "./errors.js";
import { statementResult } from "./index.js";
import { parseSettings } from "./options.js";
import { changeStatements, ident, inlineSql, orderClause, prepareValue, whereClause } from "./sql.js";
import { declaredType, resultType, toJsonSafe } from "./values.js";
import type { SqlValue } from "./protocol.js";
import { sqliteAdapterFactory as localityFactory } from "./index.js";

const config = (options: ConnectionConfig["options"]): ConnectionConfig => ({
  id: "00000000-0000-4000-8000-000000000000",
  name: "x",
  engine: "sqlite",
  options,
  readOnly: false,
});

describe("settings", () => {
  it("needs a full path to the file", () => {
    const path = process.platform === "win32" ? "C:\\data\\app.db" : "/data/app.db";
    expect(parseSettings(config({ path }))).toEqual({ path, readOnly: false });
    expect(() => parseSettings(config({}))).toThrow(/Choose a database file/);
    expect(() => parseSettings(config({ path: "app.db" }))).toThrow(/full path/);
  });
});

describe("mapSqliteError", () => {
  const ctx: ErrorContext = { operation: "write", path: "/data/app.db", readOnly: false };
  const err = (errcode: number, message = `sqlite says ${errcode}`) => Object.assign(new Error(message), { errcode, errstr: "x" });

  it.each([
    [2067, "constraint-violation", /already exists/],
    [1555, "constraint-violation", /already exists/],
    [787, "constraint-violation", /foreign key/],
    [275, "constraint-violation", /check rule/],
    [5, "timeout", /locked/],
    [517, "timeout", /COMMIT or ROLLBACK/],
    [8, "permission-denied", /can't be written/],
    [23, "read-only", /VACUUM INTO/],
    [26, "invalid-input", /isn't a SQLite database/],
    [9, "cancelled", /cancelled/],
    [20, "invalid-input", /doesn't fit/],
  ])("maps result code %i to %s", (errcode, code, message) => {
    expect(mapSqliteError(err(errcode), ctx)).toMatchObject({ code, message: expect.stringMatching(message) });
  });

  it("knows read-only connections, empty columns and missing tables", () => {
    expect(mapSqliteError(err(8), { ...ctx, readOnly: true })).toMatchObject({ code: "read-only" });
    expect(mapSqliteError(err(1299, "NOT NULL constraint failed: people.email"), ctx)).toMatchObject({ message: '"email" can\'t be empty.' });
    expect(mapSqliteError(err(1, "no such table: nope"), ctx)).toMatchObject({ code: "not-found" });
    expect(mapSqliteError(err(1, "no such column: nope"), ctx)).toMatchObject({ code: "invalid-input" });
  });

  it("shows SQLite's message for query editor errors, and leaves other errors alone", () => {
    expect(mapSqliteError(err(1, 'near "SELEKT": syntax error'), { ...ctx, operation: "query" })).toMatchObject({
      code: "query-failed",
      message: 'near "SELEKT": syntax error',
    });
    const plain = new Error("not from sqlite");
    expect(mapSqliteError(plain, ctx)).toBe(plain);
  });
});

describe("SQL building", () => {
  const fields: FieldInfo[] = [
    { name: "id", type: "integer", nullable: false, isPrimaryKey: true },
    { name: "score", type: "real", nullable: true, isPrimaryKey: false },
    { name: "raw", type: "blob", nullable: true, isPrimaryKey: false },
    { name: "doc", type: "json", nullable: true, isPrimaryKey: false },
    { name: "anything", type: "any", nullable: true, isPrimaryKey: false },
  ];

  it("quotes identifiers with double quotes", () => {
    expect(ident('we"ird')).toBe('"we""ird"');
  });

  it("builds WHERE clauses with parameters only", () => {
    const values: SqlValue[] = [];
    const sql = whereClause(
      [
        { field: "id", op: "gt", value: 5 },
        { field: "doc", op: "contains", value: "50%_off|" },
        { field: "score", op: "eq", value: null },
        { field: "anything", op: "neq", value: 1 },
      ],
      fields,
      values,
    );
    expect(sql).toBe(` WHERE "id" > ? AND LOWER(CAST("doc" AS TEXT)) LIKE LOWER(?) ESCAPE '|' AND "score" IS NULL AND "anything" IS NOT ?`);
    expect(values).toEqual([5n, "%50|%|_off||%", 1n]);
  });

  it("orders by the sort and then the key, else every column", () => {
    expect(orderClause([{ field: "score", direction: "desc" }], ["id"], ["id", "score"])).toBe(' ORDER BY "score" DESC, "id" ASC');
    expect(orderClause([{ field: "id", direction: "desc" }], ["id"], ["id", "score"])).toBe(' ORDER BY "id" DESC');
    expect(orderClause(undefined, [], ["x", "y"])).toBe(' ORDER BY "x" ASC, "y" ASC');
  });

  it("binds whole numbers as integers except in REAL columns, and converts the rest", () => {
    expect(prepareValue(fields, "anything", 5)).toBe(5n);
    expect(prepareValue(fields, "score", 5)).toBe(5);
    expect(prepareValue(fields, "anything", 2.5)).toBe(2.5);
    expect(prepareValue(fields, "raw", "\\x01ff")).toEqual(Buffer.from([1, 255]));
    expect(prepareValue(fields, "doc", ["a", { b: 1 }])).toBe('["a",{"b":1}]');
    expect(prepareValue(fields, "anything", true)).toBe(1n);
    expect(prepareValue(fields, "anything", undefined)).toBeNull();
  });

  it("builds and previews staged edits in apply order", () => {
    const info = { fields, columns: new Set(fields.map((f) => f.name)) };
    const statements = changeStatements("t", info, {
      inserts: [{ id: 3, doc: { q: "it's" }, raw: "\\x00" }, {}],
      updates: [{ key: { id: 1 }, changes: { score: 1.5 } }],
      deletes: [{ id: 2 }],
    });
    expect(statements.map((s) => inlineSql(s.text, s.values))).toEqual([
      'DELETE FROM "t" WHERE "id" = 2',
      'UPDATE "t" SET "score" = 1.5 WHERE "id" = 1',
      `INSERT INTO "t" ("id", "raw", "doc") VALUES (3, X'00', '{"q":"it''s"}')`,
      'INSERT INTO "t" DEFAULT VALUES',
    ]);
    expect(() => changeStatements("t", info, { updates: [{ key: { id: 1 }, changes: { nope: 1 } }] })).toThrow(/Unknown column/);
  });
});

describe("values", () => {
  it("returns big integers as text and blobs as hex", () => {
    expect(toJsonSafe(10n)).toBe(10);
    expect(toJsonSafe(9007199254740993n)).toBe("9007199254740993");
    expect(toJsonSafe(-9007199254740993n)).toBe("-9007199254740993");
    expect(toJsonSafe(new Uint8Array([1, 255]))).toBe("\\x01ff");
    expect(toJsonSafe("x")).toBe("x");
  });

  it("names types from declarations, or from the values of computed columns", () => {
    expect(declaredType("VARCHAR(20)")).toBe("varchar(20)");
    expect(declaredType("")).toBe("any");
    const rows: SqlValue[][] = [
      [1n, 1n, "a", null],
      [2.5, 2n, 3n, null],
    ];
    const col = (i: number) => resultType({ name: "c", type: null }, rows, i);
    expect([col(0), col(1), col(2), col(3)]).toEqual(["real", "integer", "any", "any"]);
  });

  it("keeps repeated column names apart and counts changed rows only for DML", () => {
    expect(statementResult({ columns: [{ name: "a", type: "INTEGER" }, { name: "a", type: null }], rows: [[1n, "x"]] }, false)).toEqual({
      fields: [
        { name: "a", type: "integer", nullable: true, isPrimaryKey: false },
        { name: "a_2", type: "text", nullable: true, isPrimaryKey: false },
      ],
      records: [{ a: 1, a_2: "x" }],
    });
    expect(statementResult({ columns: [], rows: [], changes: 4 }, true)).toEqual({ fields: [], records: [], affected: 4 });
    expect(statementResult({ columns: [], rows: [], changes: 4 }, false)).toEqual({ fields: [], records: [] });
  });
});

describe("isLocal", () => {
  const settings = (options: ConnectionConfig["options"]): ConnectionConfig => ({ id: "c", name: "c", engine: "sqlite", options, readOnly: false });
  it.each([["{\"path\":\"/data/app.db\"}",true]] as [string, boolean][])("%s is local: %s", (options, expected) => {
    expect(localityFactory().isLocal?.(settings(JSON.parse(options) as ConnectionConfig["options"]))).toBe(expected);
  });
});
