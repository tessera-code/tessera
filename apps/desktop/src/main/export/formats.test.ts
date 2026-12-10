import { describe, expect, it } from "vitest";
import type { DataRecord } from "@tessera/core";
import { checkSqlOptions, jsonFormat, qualifiedName, quoteName, sqlFormat, sqlLiteral, type TextFormat } from "./formats";

/** The whole text a format makes for these batches of records. */
function render(format: TextFormat, columns: string[], ...batches: DataRecord[][]): string {
  let text = format.head(columns);
  let before = 0;
  for (const records of batches) {
    text += format.rows(columns, records, before);
    before += records.length;
  }
  return text + format.tail(before);
}

describe("jsonFormat", () => {
  const rows = [[{ id: 1, tags: ["a"] }], [{ id: 2, name: null }]];

  it("writes an array with one object per line, across batches", () => {
    const text = render(jsonFormat({ style: "array" }), ["id"], ...rows);
    expect(text).toBe('[\n  {"id":1,"tags":["a"]},\n  {"id":2,"name":null}\n]\n');
    expect(JSON.parse(text)).toEqual([{ id: 1, tags: ["a"] }, { id: 2, name: null }]);
    expect(render(jsonFormat({ style: "array" }), ["id"], [])).toBe("[]\n");
  });

  it("writes JSON Lines", () => {
    expect(render(jsonFormat({ style: "lines" }), ["id"], ...rows)).toBe('{"id":1,"tags":["a"]}\n{"id":2,"name":null}\n');
  });
});

describe("sqlFormat", () => {
  const records = [
    { id: 1, name: "O'Brien", ok: true },
    { id: 2, name: null, ok: false },
    { id: 3, name: "a\\b", ok: null },
  ];

  it("groups rows into multi-row INSERTs in the dialect's quoting", () => {
    const text = render(sqlFormat({ dialect: "postgres", table: "public.people", rowsPerStatement: 2 }), ["id", "name", "ok"], records);
    expect(text).toBe(
      'INSERT INTO "public"."people" ("id", "name", "ok") VALUES\n' +
        "  (1, 'O''Brien', TRUE),\n" +
        "  (2, NULL, FALSE);\n" +
        'INSERT INTO "public"."people" ("id", "name", "ok") VALUES\n' +
        "  (3, 'a\\b', NULL);\n",
    );
  });

  it("writes one row per statement for Oracle, and 1/0 for booleans", () => {
    const text = render(sqlFormat({ dialect: "oracle", table: "PEOPLE", rowsPerStatement: 100 }), ["id", "ok"], records.slice(0, 2));
    expect(text).toBe('INSERT INTO "PEOPLE" ("id", "ok") VALUES (1, 1);\nINSERT INTO "PEOPLE" ("id", "ok") VALUES (2, 0);\n');
  });

  it("writes nothing for no rows", () => {
    expect(render(sqlFormat({ dialect: "mysql", table: "t", rowsPerStatement: 10 }), ["a"], [])).toBe("");
  });
});

describe("SQL quoting", () => {
  it("quotes names for each dialect", () => {
    expect(quoteName('we"ird', "postgres")).toBe('"we""ird"');
    expect(quoteName("we`ird", "mysql")).toBe("`we``ird`");
    expect(quoteName("we]ird", "sqlserver")).toBe("[we]]ird]");
    expect(qualifiedName("dbo. orders", "sqlserver")).toBe("[dbo].[orders]");
  });

  it("writes literals for each dialect", () => {
    expect(sqlLiteral("a\\'b", "mysql")).toBe("'a\\\\''b'");
    expect(sqlLiteral("é", "sqlserver")).toBe("N'é'");
    expect(sqlLiteral(true, "sqlserver")).toBe("1");
    expect(sqlLiteral(true, "sqlite")).toBe("TRUE");
    expect(sqlLiteral({ a: [1] }, "postgres")).toBe(`'{"a":[1]}'`);
    expect(sqlLiteral(1.5, "postgres")).toBe("1.5");
    expect(sqlLiteral(undefined, "postgres")).toBe("NULL");
  });

  it("needs a table name of at most three parts", () => {
    expect(checkSqlOptions({ dialect: "postgres", table: "orders", rowsPerStatement: 1 })).toBeUndefined();
    expect(checkSqlOptions({ dialect: "postgres", table: " ", rowsPerStatement: 1 })).toMatch(/name of the table/);
    expect(checkSqlOptions({ dialect: "postgres", table: "a..b", rowsPerStatement: 1 })).toMatch(/name of the table/);
    expect(checkSqlOptions({ dialect: "sqlserver", table: "a.b.c.d", rowsPerStatement: 1 })).toMatch(/three parts/);
  });
});
