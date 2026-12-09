import { describe, expect, it } from "vitest";
import { diffSchemas, type SchemaTable } from "@tessera/core";
import { buildComparison, type SchemaSql } from "./schema-compare";

const table = (name: string, columns: string[]): SchemaTable => ({
  name,
  columns: columns.map((c) => ({ name: c, type: "text", nullable: true })),
  constraints: [],
  indexes: [],
});

const sql: SchemaSql = {
  objectDdl: (o) => ("table" in o ? `table ${o.table.name} (${o.table.columns.map((c) => c.name).join(", ")})` : `view ${o.view.name}`),
};
const names = { source: "app.public on \"Dev\"", target: "app.public on \"Prod\"" };
const now = new Date("2026-12-09T10:30:00Z");

describe("buildComparison", () => {
  it("lists tables then views by name, with both sides' DDL", () => {
    const diff = diffSchemas(
      { tables: [table("orders", ["id", "total"]), table("audit", ["id"])], views: [{ name: "v", materialized: false, definition: "SELECT 1", dependsOn: [] }] },
      { tables: [table("orders", ["id"]), table("legacy", ["id"])], views: [] },
    );
    const result = buildComparison(sql, diff, { statements: [], warnings: [] }, names, now);
    expect(result.objects).toEqual([
      { kind: "table", name: "audit", status: "added", summary: "", sourceDdl: "table audit (id)" },
      { kind: "table", name: "legacy", status: "removed", summary: "", targetDdl: "table legacy (id)" },
      { kind: "table", name: "orders", status: "changed", summary: "1 column added", sourceDdl: "table orders (id, total)", targetDdl: "table orders (id)" },
      { kind: "view", name: "v", status: "added", summary: "", sourceDdl: "view v" },
    ]);
  });

  it("writes the script with a header, warnings and a statement count that leaves out the transaction", () => {
    const migration = {
      statements: ["BEGIN;", 'SET LOCAL search_path TO "public";', 'DROP TABLE "legacy";', 'ALTER TABLE "orders" ADD COLUMN "total" text;', "COMMIT;"],
      warnings: ["Table legacy is dropped, with all its data."],
    };
    const result = buildComparison(sql, { tables: [], views: [] }, migration, names, now);
    expect(result.statements).toBe(2);
    expect(result.warnings).toEqual(migration.warnings);
    expect(result.script).toBe(
      [
        '-- Makes app.public on "Prod" match app.public on "Dev".',
        "-- Made by Tessera on 2026-12-09 10:30 UTC. Review it before running it.",
        "--",
        "-- Warnings:",
        "--   * Table legacy is dropped, with all its data.",
        "",
        "BEGIN;",
        "",
        'SET LOCAL search_path TO "public";',
        "",
        'DROP TABLE "legacy";',
        "",
        'ALTER TABLE "orders" ADD COLUMN "total" text;',
        "",
        "COMMIT;",
        "",
      ].join("\n"),
    );
  });

  it("says when there is nothing to run", () => {
    const result = buildComparison(sql, { tables: [], views: [] }, { statements: [], warnings: [] }, names, now);
    expect(result.statements).toBe(0);
    expect(result.script).toContain("-- There is nothing to run: the schemas match.");
  });
});
