import { describe, expect, it } from "vitest";
import type { AdapterCapabilities, FieldInfo } from "@tessera/core";
import type { ImportPreview } from "../../../shared/ipc";
import {
  canImportInto,
  canImportNew,
  importProgressText,
  importRequest,
  kindFor,
  planExisting,
  planNewTable,
  planProblem,
  sampleText,
  tableNameFor,
} from "./import-model";

const sql: AdapterCapabilities = {
  model: "relational",
  queryLanguage: "sql",
  transactions: true,
  schemas: true,
  tableCreation: { types: { text: "text", integer: "bigint", number: "double precision", boolean: "boolean", date: "date", datetime: "timestamp" } },
};
const mysql: AdapterCapabilities = { ...sql, schemas: false };
const mongo: AdapterCapabilities = { model: "document", queryLanguage: "mongo", transactions: false, schemas: false, tableCreation: {} };
const redis: AdapterCapabilities = { model: "key-value", queryLanguage: "redis", transactions: false, schemas: false };

const preview: ImportPreview = {
  fileId: "33333333-3333-4333-8333-333333333333",
  fileName: "Sales 2024.xlsx",
  format: "xlsx",
  size: 1000,
  options: { header: true, sheet: "Q1" },
  sheets: ["Q1"],
  columns: [
    { name: "Order ID", kind: "integer" },
    { name: "zip", kind: "integer" },
    { name: "total", kind: "number" },
  ],
  rows: [["1", "02134", "9.5"]],
  sampled: 1,
  complete: true,
};

const field = (name: string, type: string): FieldInfo => ({ name, type, nullable: true, isPrimaryKey: false });

describe("canImportInto and canImportNew", () => {
  it("imports into tables and collections, not views or Redis", () => {
    expect(canImportInto({ path: ["db", "public", "t"], kind: "table" }, sql)).toBe(true);
    expect(canImportInto({ path: ["db", "c"], kind: "collection" }, mongo)).toBe(true);
    expect(canImportInto({ path: ["db", "public", "v"], kind: "view" }, sql)).toBe(false);
    expect(canImportInto({ path: ["0", "user:*"], kind: "keyPattern" }, redis)).toBe(false);
  });

  it("makes new tables in schemas, in databases without schemas, and at SQLite's top level", () => {
    expect(canImportNew({ path: ["db", "public"], kind: "schema" }, sql)).toBe(true);
    expect(canImportNew({ path: ["db"], kind: "database" }, sql)).toBe(false);
    expect(canImportNew({ path: ["shop"], kind: "database" }, mysql)).toBe(true);
    expect(canImportNew({ path: [], kind: "database" }, mysql)).toBe(true);
    expect(canImportNew({ path: ["shop"], kind: "database" }, mongo)).toBe(true);
    expect(canImportNew({ path: ["shop"], kind: "database" }, { ...mysql, tableCreation: undefined } as AdapterCapabilities)).toBe(false);
  });
});

describe("tableNameFor", () => {
  it.each([
    ["Sales 2024.xlsx", "sales_2024"],
    ["2024-orders.csv", "t_2024_orders"],
    ["Ünïcode café.json", "ünïcode_café"],
    ["...csv", "imported"],
  ])("names %j %j", (file, name) => {
    expect(tableNameFor(file)).toBe(name);
  });
});

describe("planNewTable", () => {
  it("takes every column, typed by its kind", () => {
    expect(planNewTable(preview, sql.tableCreation?.types)).toEqual([
      { source: 0, include: true, target: "Order ID", kind: "integer", type: "bigint" },
      { source: 1, include: true, target: "zip", kind: "integer", type: "bigint" },
      { source: 2, include: true, target: "total", kind: "number", type: "double precision" },
    ]);
  });
});

describe("planExisting", () => {
  it("matches columns by name, ignoring case and punctuation, and reads text columns as text", () => {
    const plan = planExisting(preview, [field("order_id", "integer"), field("ZIP", "varchar(10)"), field("amount", "numeric")]);
    expect(plan).toEqual([
      { source: 0, include: true, target: "order_id", kind: "integer", type: "" },
      { source: 1, include: true, target: "ZIP", kind: "text", type: "" },
      { source: 2, include: false, target: "", kind: "number", type: "" },
    ]);
  });

  it("doesn't send two file columns into one table column", () => {
    const twice: ImportPreview = { ...preview, columns: [{ name: "a", kind: "text" }, { name: "A", kind: "text" }] };
    expect(planExisting(twice, [field("a", "text")]).map((c) => c.target)).toEqual(["a", ""]);
  });

  it("reads values as the table's column type says, whatever the file looked like", () => {
    expect(kindFor(field("n", "NVARCHAR2(20)"), "integer")).toBe("text");
    expect(kindFor(field("n", "real"), "text")).toBe("number");
    expect(kindFor(field("n", "numeric(12,2)"), "integer")).toBe("number");
    expect(kindFor(field("n", "bigint"), "text")).toBe("integer");
    expect(kindFor(field("n", "tinyint(1)"), "boolean")).toBe("boolean");
    expect(kindFor(field("n", "NUMBER(1)"), "boolean")).toBe("boolean");
    expect(kindFor(field("n", "bit"), "integer")).toBe("boolean");
    expect(kindFor(field("n", "timestamp without time zone"), "date")).toBe("datetime");
    expect(kindFor(field("n", "DATE"), "datetime")).toBe("datetime");
    expect(kindFor(field("n", "date"), "text")).toBe("date");
    expect(kindFor(field("n", "interval"), "text")).toBe("text");
    expect(["int4", "integer", "int unsigned", "smallint", "bigserial", "long"].map((type) => kindFor(field("n", type), "text"))).toEqual(Array(6).fill("integer"));
  });
});

describe("planProblem", () => {
  const into = { kind: "new" as const, parent: { path: ["db", "public"], kind: "schema" as const } };
  const plan = planNewTable(preview, sql.tableCreation?.types);

  it("accepts a good plan", () => {
    expect(planProblem(into, "sales", plan, true)).toBeUndefined();
  });

  it("finds bad table and column names, bad types, repeats and nothing chosen", () => {
    expect(planProblem(into, "", plan, true)).toBe("Give the table a name.");
    expect(planProblem(into, "s", plan.map((c, i) => (i === 0 ? { ...c, type: "int; drop" } : c)), true)).toMatch(/doesn't look like a column type/);
    expect(planProblem(into, "s", plan.map((c, i) => (i === 0 ? { ...c, type: "" } : c)), false)).toBeUndefined();
    expect(planProblem(into, "s", plan.map((c) => ({ ...c, target: "x" })), true)).toBe('Two columns are named "x".');
    expect(planProblem(into, "s", plan.map((c) => ({ ...c, include: false })), true)).toBe("Choose at least one column to import.");
    const existing = { kind: "existing" as const, target: { path: ["db", "public", "t"], kind: "table" as const } };
    expect(planProblem(existing, "", plan.map((c) => ({ ...c, target: "" })), false)).toBe("Choose at least one column to import.");
  });
});

describe("importRequest", () => {
  it("sends the included columns, with types only for a new SQL table", () => {
    const into = { kind: "new" as const, parent: { path: ["db", "public"], kind: "schema" as const } };
    const plan = planNewTable(preview, sql.tableCreation?.types).map((c, i) => (i === 1 ? { ...c, include: false } : c));
    expect(importRequest("r", "c", preview, into, " sales ", plan, true)).toEqual({
      requestId: "r",
      connectionId: "c",
      fileId: preview.fileId,
      options: preview.options,
      destination: { kind: "new", parent: into.parent, name: "sales" },
      columns: [
        { source: 0, target: "Order ID", kind: "integer", type: "bigint" },
        { source: 2, target: "total", kind: "number", type: "double precision" },
      ],
    });
    const target = { path: ["db", "public", "t"], kind: "table" as const };
    expect(importRequest("r", "c", preview, { kind: "existing", target }, "", planExisting(preview, [field("zip", "text")]), false).columns).toEqual([{ source: 1, target: "zip", kind: "text" }]);
  });
});

describe("texts", () => {
  it("describes progress and how much the preview read", () => {
    expect(importProgressText({ rows: 1234, bytes: 50, totalBytes: 200 })).toBe("1,234 rows imported · 25%");
    expect(sampleText({ sampled: 3, complete: true, rows: [[], [], []] })).toBe("The file has 3 rows.");
    expect(sampleText({ sampled: 120, complete: true, rows: Array(50).fill([]) })).toBe("The file has 120 rows; the first 50 are shown.");
    expect(sampleText({ sampled: 1000, complete: false, rows: Array(50).fill([]) })).toBe("Showing the first 50 rows. Column types were guessed from the first 1,000.");
  });
});
