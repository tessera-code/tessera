import { describe, expect, it } from "vitest";
import type { AdapterCapabilities } from "@tessera/core";
import { addToHistory, editorLanguage, qualifiedName, referencedTables, selectStatement, sqlDialect, sqlName } from "./query-model";

const pgCaps: AdapterCapabilities = { model: "relational", queryLanguage: "sql", transactions: true, schemas: true };
const memCaps: AdapterCapabilities = { ...pgCaps, transactions: false, schemas: false };

describe("query helpers", () => {
  it("picks the editor language per engine", () => {
    expect(editorLanguage("postgres", pgCaps)).toBe("pgsql");
    expect(editorLanguage("memory", memCaps)).toBe("sql");
    expect(editorLanguage("mongodb", { ...pgCaps, queryLanguage: "mongo" })).toBe("javascript");
  });

  it("quotes names only when needed", () => {
    expect(sqlName("orders")).toBe("orders");
    expect(sqlName("Order Items")).toBe('"Order Items"');
    expect(sqlName('we"ird')).toBe('"we""ird"');
    expect(sqlName("Orders", "mysql")).toBe("`Orders`");
  });

  it("writes a starting SELECT without the database or the public schema", () => {
    expect(selectStatement({ path: ["shop", "public", "orders"], kind: "table" }, "postgres", pgCaps)).toBe("SELECT *\nFROM orders\nLIMIT 100;\n");
    expect(qualifiedName({ path: ["shop", "Sales", "Orders"], kind: "table" }, "postgres", pgCaps)).toBe('"Sales"."Orders"');
    expect(qualifiedName({ path: ["demo", "customers"], kind: "table" }, "memory", memCaps)).toBe("demo.customers");
    expect(selectStatement({ path: ["db2", "user:*"], kind: "keyPattern" }, "redis", { ...pgCaps, queryLanguage: "redis" })).toBe("SELECT 2\nSCAN 0 MATCH user:* COUNT 1000\n");
    expect(selectStatement({ path: ["db0", "my key:*"], kind: "keyPattern" }, "redis", { ...pgCaps, queryLanguage: "redis" })).toBe('SELECT 0\nSCAN 0 MATCH "my key:*" COUNT 1000\n');
    const cql = { ...memCaps, model: "wide-column" as const, queryLanguage: "cql" as const, schemas: false };
    expect(selectStatement({ path: ["shop", "Orders"], kind: "table" }, "cassandra", cql)).toBe('SELECT *\nFROM shop."Orders"\nLIMIT 100;\n');
    expect(editorLanguage("cassandra", cql)).toBe("sql");
    expect(sqlDialect("cassandra")).toEqual({ dollarQuotes: true });
    const partiql = { ...memCaps, model: "document" as const, queryLanguage: "partiql" as const, schemas: false };
    expect(selectStatement({ path: ["Orders"], kind: "table" }, "dynamodb", partiql)).toBe('SELECT *\nFROM "Orders";\n');
  });

  it("finds the tables a statement uses, by name and alias", () => {
    const refs = referencedTables(`SELECT o.id, c.name FROM shop.orders o JOIN "Sales"."Customer List" AS c ON c.id = o.customer_id WHERE x`);
    expect(Object.fromEntries(refs)).toEqual({ orders: "shop.orders", o: "shop.orders", "Customer List": "Sales.Customer List", c: "Sales.Customer List" });
    expect(Object.fromEntries(referencedTables("UPDATE people SET a = 1 WHERE id = 2"))).toEqual({ people: "people" });
    expect(Object.fromEntries(referencedTables("DELETE FROM t WHERE id = 1"))).toEqual({ t: "t" });
  });

  it("keeps history newest first, replacing a repeat of the latest query", () => {
    const e = (text: string, at: number) => ({ text, at, ok: true, summary: "" });
    let h = addToHistory([], e("SELECT 1", 1));
    h = addToHistory(h, e("SELECT 2", 2));
    h = addToHistory(h, e("SELECT 2", 3));
    expect(h.map((x) => [x.text, x.at])).toEqual([
      ["SELECT 2", 3],
      ["SELECT 1", 1],
    ]);
  });
});

describe("SQLite", () => {
  const caps: AdapterCapabilities = { model: "relational", queryLanguage: "sql", transactions: true, schemas: false };
  it("splits with the SQLite dialect and names top-level tables plainly", () => {
    expect(sqlDialect("sqlite")).toEqual({ sqlite: true });
    expect(editorLanguage("sqlite", caps)).toBe("sql");
    expect(selectStatement({ path: ["Order Items"], kind: "table" }, "sqlite", caps)).toBe('SELECT *\nFROM "Order Items"\nLIMIT 100;\n');
  });
});

describe("MongoDB", () => {
  const caps: AdapterCapabilities = { model: "document", queryLanguage: "mongo", transactions: false, schemas: false };
  it("opens a collection with a shell find", () => {
    expect(selectStatement({ path: ["shop", "orders"], kind: "collection" }, "mongodb", caps)).toBe('db.getSiblingDB("shop").orders.find({}).limit(100)\n');
    expect(selectStatement({ path: ["shop", "my orders"], kind: "collection" }, "mongodb", caps)).toBe(
      'db.getSiblingDB("shop").getCollection("my orders").find({}).limit(100)\n',
    );
  });
});

describe("SQL Server", () => {
  const caps: AdapterCapabilities = { model: "relational", queryLanguage: "sql", transactions: true, schemas: true };
  it("writes T-SQL: brackets, TOP, and no dbo", () => {
    expect(sqlDialect("mssql")).toEqual({ tsql: true });
    expect(sqlName("Order Items", "mssql")).toBe("[Order Items]");
    expect(qualifiedName({ path: ["shop", "dbo", "orders"], kind: "table" }, "mssql", caps)).toBe("orders");
    expect(qualifiedName({ path: ["shop", "Sales", "orders"], kind: "table" }, "mssql", caps)).toBe("[Sales].orders");
    expect(selectStatement({ path: ["shop", "dbo", "Order Items"], kind: "table" }, "mssql", caps)).toBe("SELECT TOP 100 *\nFROM shop.dbo.[Order Items];\n");
  });
});

describe("Oracle", () => {
  const caps: AdapterCapabilities = { model: "relational", queryLanguage: "sql", transactions: true, schemas: false };
  it("writes Oracle SQL: upper-case names bare, others quoted, and FETCH FIRST", () => {
    expect(sqlDialect("oracle")).toEqual({ oracle: true });
    expect(sqlName("ORDERS", "oracle")).toBe("ORDERS");
    expect(sqlName("V$SESSION", "oracle")).toBe("V$SESSION");
    expect(sqlName("orders", "oracle")).toBe('"orders"');
    expect(qualifiedName({ path: ["HR", "Order Items"], kind: "table" }, "oracle", caps)).toBe('HR."Order Items"');
    expect(selectStatement({ path: ["HR", "EMPLOYEES"], kind: "table" }, "oracle", caps)).toBe("SELECT *\nFROM HR.EMPLOYEES\nFETCH FIRST 100 ROWS ONLY;\n");
  });
});
