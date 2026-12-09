import { describe, expect, it } from "vitest";
import { diffSchemas, type SchemaSnapshot, type SchemaTable, type SchemaView } from "@tessera/core";
import { migrationScript, objectDdl } from "./migration.js";

const customers: SchemaTable = {
  name: "customers",
  columns: [
    { name: "id", type: "serial", nullable: false },
    { name: "email", type: "text", nullable: false, collation: '"C"' },
    { name: "created", type: "timestamp with time zone", nullable: false, default: "now()" },
  ],
  constraints: [{ name: "customers_pkey", kind: "primary-key", definition: "PRIMARY KEY (id)" }],
  indexes: [{ name: "customers_email", unique: true, definition: "USING btree (lower(email))" }],
};

const orders: SchemaTable = {
  name: "orders",
  columns: [
    { name: "id", type: "bigint", nullable: false, identity: "always" },
    { name: "customer_id", type: "integer", nullable: false },
    { name: "total", type: "numeric(10,2)", nullable: true, generated: "GENERATED ALWAYS AS (0) STORED" },
  ],
  constraints: [
    { name: "orders_pkey", kind: "primary-key", definition: "PRIMARY KEY (id)" },
    { name: "orders_customer_id_fkey", kind: "foreign-key", definition: "FOREIGN KEY (customer_id) REFERENCES customers(id)" },
  ],
  indexes: [],
};

const view = (name: string, definition: string, dependsOn: string[], materialized = false): SchemaView => ({ name, definition, dependsOn, materialized });
const schema = (tables: SchemaTable[], views: SchemaView[] = []): SchemaSnapshot => ({ tables, views });
const script = (source: SchemaSnapshot, target: SchemaSnapshot) => migrationScript(diffSchemas(source, target), "app");

describe("objectDdl", () => {
  it("writes a table with its constraints and indexes", () => {
    expect(objectDdl({ table: customers })).toBe(
      [
        "CREATE TABLE \"customers\" (",
        '    "id" serial NOT NULL,',
        '    "email" text COLLATE "C" NOT NULL,',
        '    "created" timestamp with time zone DEFAULT now() NOT NULL,',
        '    CONSTRAINT "customers_pkey" PRIMARY KEY (id)',
        ");",
        'CREATE UNIQUE INDEX "customers_email" ON "customers" USING btree (lower(email));',
      ].join("\n"),
    );
    expect(objectDdl({ table: orders })).toContain('"id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL');
    expect(objectDdl({ table: orders })).toContain('"total" numeric(10,2) GENERATED ALWAYS AS (0) STORED,');
    expect(objectDdl({ table: { name: "events", columns: [], constraints: [], indexes: [], partitionBy: "RANGE (at)" } })).toBe(
      'CREATE TABLE "events" () PARTITION BY RANGE (at);',
    );
    expect(objectDdl({ view: view("recent", "SELECT 1", [], true) })).toBe('CREATE MATERIALIZED VIEW "recent" AS\nSELECT 1;');
  });
});

describe("migrationScript", () => {
  it("does nothing when the schemas match", () => {
    expect(script(schema([customers]), schema([customers]))).toEqual({ statements: [], warnings: [] });
  });

  it("creates missing tables in one transaction, with foreign keys added last", () => {
    const { statements, warnings } = script(schema([customers, orders]), schema([]));
    expect(statements[0]).toBe("BEGIN;");
    expect(statements[1]).toBe('SET LOCAL search_path TO "app";');
    expect(statements.at(-1)).toBe("COMMIT;");
    const body = statements.slice(2, -1);
    expect(body[0]).toMatch(/^CREATE TABLE "customers"/);
    expect(body[1]).toMatch(/^CREATE TABLE "orders"/);
    expect(body[1]).not.toContain("FOREIGN KEY");
    expect(body.slice(2)).toEqual([
      'CREATE UNIQUE INDEX "customers_email" ON "customers" USING btree (lower(email));',
      'ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_fkey" FOREIGN KEY (customer_id) REFERENCES customers(id);',
    ]);
    expect(warnings).toEqual([]);
  });

  it("drops tables that aren't in the source, warning about their data", () => {
    const { statements, warnings } = script(schema([]), schema([customers, orders]));
    expect(statements.slice(2, -1)).toEqual(['DROP TABLE "customers", "orders";']);
    expect(warnings).toEqual(["Table customers is dropped, with all its data.", "Table orders is dropped, with all its data."]);
  });

  it("adds, drops and alters columns", () => {
    const source: SchemaTable = {
      ...customers,
      columns: [
        { name: "id", type: "serial", nullable: false },
        { name: "email", type: "character varying(200)", nullable: true },
        { name: "created", type: "timestamp with time zone", nullable: false },
        { name: "name", type: "text", nullable: false, default: "''::text" },
      ],
    };
    const target: SchemaTable = {
      ...customers,
      columns: [...customers.columns, { name: "legacy", type: "text", nullable: true }],
    };
    const { statements, warnings } = script(schema([source]), schema([target]));
    expect(statements.slice(2, -1)).toEqual([
      'ALTER TABLE "customers" DROP COLUMN "legacy";',
      'ALTER TABLE "customers" ADD COLUMN "name" text DEFAULT \'\'::text NOT NULL;',
      'ALTER TABLE "customers" ALTER COLUMN "email" TYPE character varying(200) USING "email"::character varying(200);',
      'ALTER TABLE "customers" ALTER COLUMN "email" DROP NOT NULL;',
      'ALTER TABLE "customers" ALTER COLUMN "created" DROP DEFAULT;',
    ]);
    expect(warnings).toEqual([
      "Column customers.legacy is dropped, with its data.",
      "Column customers.email changes type from text to character varying(200). This fails if a value can't be converted.",
    ]);
  });

  it("warns about changes that can fail or can't be made", () => {
    const target: SchemaTable = { name: "t", columns: [{ name: "a", type: "integer", nullable: true }, { name: "b", type: "integer", nullable: true }], constraints: [], indexes: [] };
    const source: SchemaTable = {
      ...target,
      columns: [
        { name: "a", type: "serial", nullable: false },
        { name: "b", type: "integer", nullable: false },
        { name: "c", type: "integer", nullable: false },
      ],
    };
    const { statements, warnings } = script(schema([source]), schema([target]));
    expect(statements.slice(2, -1)).toEqual(['ALTER TABLE "t" ADD COLUMN "c" integer NOT NULL;', 'ALTER TABLE "t" ALTER COLUMN "b" SET NOT NULL;']);
    expect(warnings).toEqual([
      "Column t.c is added as NOT NULL without a default. This fails if the table has rows.",
      "Column t.a changes from integer to serial, which needs a sequence created or dropped. Change it by hand.",
      "Column t.b becomes NOT NULL. This fails if any row has a NULL there.",
    ]);
  });

  it("turns identity on, off and between kinds", () => {
    const col = (identity?: "always" | "by-default", def?: string) => ({
      name: "t",
      columns: [{ name: "id", type: "bigint", nullable: false, ...(identity ? { identity } : {}), ...(def ? { default: def } : {}) }],
      constraints: [],
      indexes: [],
    });
    const body = (source: SchemaTable, target: SchemaTable) => script(schema([source]), schema([target])).statements.slice(2, -1);
    expect(body(col("always"), col(undefined, "0"))).toEqual([
      'ALTER TABLE "t" ALTER COLUMN "id" DROP DEFAULT;',
      'ALTER TABLE "t" ALTER COLUMN "id" ADD GENERATED ALWAYS AS IDENTITY;',
    ]);
    expect(body(col(), col("by-default"))).toEqual(['ALTER TABLE "t" ALTER COLUMN "id" DROP IDENTITY;']);
    expect(body(col("by-default"), col("always"))).toEqual(['ALTER TABLE "t" ALTER COLUMN "id" SET GENERATED BY DEFAULT;']);
  });

  it("re-adds a column whose generated expression changes", () => {
    const changed: SchemaTable = { ...orders, columns: orders.columns.map((c) => (c.name === "total" ? { ...c, generated: "GENERATED ALWAYS AS (1) STORED" } : c)) };
    expect(script(schema([customers, changed]), schema([customers, orders])).statements.slice(2, -1)).toEqual([
      'ALTER TABLE "orders" DROP COLUMN "total";',
      'ALTER TABLE "orders" ADD COLUMN "total" numeric(10,2) GENERATED ALWAYS AS (1) STORED;',
    ]);
  });

  it("drops changed constraints and indexes before adding them back, foreign keys outermost", () => {
    const source: SchemaTable = {
      ...orders,
      constraints: [
        { name: "orders_pkey", kind: "primary-key", definition: "PRIMARY KEY (id, customer_id)" },
        { name: "orders_customer_id_fkey", kind: "foreign-key", definition: "FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE" },
      ],
      indexes: [{ name: "orders_customer", unique: false, definition: "USING btree (customer_id)" }],
    };
    const target: SchemaTable = { ...orders, indexes: [{ name: "orders_customer", unique: false, definition: "USING hash (customer_id)" }] };
    expect(script(schema([customers, source]), schema([customers, target])).statements.slice(2, -1)).toEqual([
      'ALTER TABLE "orders" DROP CONSTRAINT "orders_customer_id_fkey";',
      'ALTER TABLE "orders" DROP CONSTRAINT "orders_pkey";',
      'DROP INDEX "orders_customer";',
      'ALTER TABLE "orders" ADD CONSTRAINT "orders_pkey" PRIMARY KEY (id, customer_id);',
      'CREATE INDEX "orders_customer" ON "orders" USING btree (customer_id);',
      'ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_fkey" FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE;',
    ]);
  });

  it("recreates views in dependency order, including views of views and of changed tables", () => {
    const base = view("base", "SELECT id FROM customers", ["customers"]);
    const top = view("top", "SELECT id FROM base", ["base"]);
    const other = view("other", "SELECT 1", []);
    // `base` changes, so `top`, which reads from it, is dropped first and created after it.
    const changedBase = { ...base, definition: "SELECT id, email FROM customers" };
    expect(script(schema([customers], [top, changedBase, other]), schema([customers], [base, top, other])).statements.slice(2, -1)).toEqual([
      'DROP VIEW "top";',
      'DROP VIEW "base";',
      'CREATE VIEW "base" AS\nSELECT id, email FROM customers;',
      'CREATE VIEW "top" AS\nSELECT id FROM base;',
    ]);

    // A changed table takes the views that read from it along.
    const widened: SchemaTable = { ...customers, columns: [...customers.columns, { name: "x", type: "text", nullable: true }] };
    const body = script(schema([widened], [base, top]), schema([customers], [base, top])).statements.slice(2, -1);
    expect(body).toEqual([
      'DROP VIEW "top";',
      'DROP VIEW "base";',
      'ALTER TABLE "customers" ADD COLUMN "x" text;',
      'CREATE VIEW "base" AS\nSELECT id FROM customers;',
      'CREATE VIEW "top" AS\nSELECT id FROM base;',
    ]);
  });

  it("drops removed views and creates materialized ones, with a warning", () => {
    const { statements, warnings } = script(schema([], [view("m", "SELECT 1", [], true)]), schema([], [view("old", "SELECT 2", [])]));
    expect(statements.slice(2, -1)).toEqual(['DROP VIEW "old";', 'CREATE MATERIALIZED VIEW "m" AS\nSELECT 1;']);
    expect(warnings).toEqual(["Materialized views are created with their data, and without their indexes: m."]);
  });

  it("warns that partitioning can't change in place", () => {
    const { warnings } = script(schema([{ ...customers, partitionBy: "HASH (id)" }]), schema([customers]));
    expect(warnings).toEqual(["Table customers is partitioned differently (HASH (id)). Postgres can't change that in place: recreate the table by hand."]);
  });
});
