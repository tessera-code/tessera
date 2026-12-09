import { describe, expect, it } from "vitest";
import { describeTableDiff, diffSchemas, hasDifferences, type SchemaSnapshot, type SchemaTable } from "./schema.js";

const customers: SchemaTable = {
  name: "customers",
  columns: [
    { name: "id", type: "serial", nullable: false },
    { name: "email", type: "text", nullable: false },
  ],
  constraints: [{ name: "customers_pkey", kind: "primary-key", definition: "PRIMARY KEY (id)" }],
  indexes: [{ name: "customers_email", unique: true, definition: "USING btree (lower(email))" }],
};

const snapshot = (tables: SchemaTable[], views: SchemaSnapshot["views"] = []): SchemaSnapshot => ({ tables, views });

describe("diffSchemas", () => {
  it("finds nothing to do for equal schemas, whatever the key order", () => {
    const reordered: SchemaTable = {
      ...customers,
      columns: customers.columns.map((c) => Object.fromEntries(Object.entries(c).reverse()) as typeof c),
    };
    const diff = diffSchemas(snapshot([customers]), snapshot([reordered]));
    expect(diff.tables[0]?.status).toBe("same");
    expect(hasDifferences(diff)).toBe(false);
  });

  it("pairs tables, columns, constraints and indexes by name", () => {
    const orders: SchemaTable = { name: "orders", columns: [{ name: "id", type: "integer", nullable: false }], constraints: [], indexes: [] };
    const legacy: SchemaTable = { name: "legacy", columns: [], constraints: [], indexes: [] };
    const changed: SchemaTable = {
      ...customers,
      columns: [
        { name: "id", type: "serial", nullable: false },
        { name: "email", type: "character varying(200)", nullable: false },
        { name: "name", type: "text", nullable: true },
      ],
      indexes: [],
    };
    const diff = diffSchemas(snapshot([changed, orders]), snapshot([customers, legacy]));

    expect(diff.tables.map((t) => [t.name, t.status])).toEqual([
      ["customers", "changed"],
      ["orders", "added"],
      ["legacy", "removed"],
    ]);
    const [table] = diff.tables;
    expect(table?.columns.map((c) => [c.name, c.status])).toEqual([
      ["id", "same"],
      ["email", "changed"],
      ["name", "added"],
    ]);
    expect(table?.constraints.map((c) => c.status)).toEqual(["same"]);
    expect(table?.indexes.map((i) => [i.name, i.status])).toEqual([["customers_email", "removed"]]);
    expect(describeTableDiff(table!)).toBe("1 column added, 1 column changed, 1 index removed");
    // Tables only on one side have no item diffs.
    expect(diff.tables[1]).toMatchObject({ columns: [], constraints: [], indexes: [], source: orders });
    expect(hasDifferences(diff)).toBe(true);
  });

  it("notices a changed default, nullability or partitioning", () => {
    const withDefault = { ...customers, columns: [customers.columns[0]!, { ...customers.columns[1]!, default: "''::text" }] };
    expect(diffSchemas(snapshot([withDefault]), snapshot([customers])).tables[0]?.status).toBe("changed");
    const nullable = { ...customers, columns: [customers.columns[0]!, { ...customers.columns[1]!, nullable: true }] };
    expect(diffSchemas(snapshot([nullable]), snapshot([customers])).tables[0]?.status).toBe("changed");
    const partitioned = { ...customers, partitionBy: "RANGE (id)" };
    const diff = diffSchemas(snapshot([partitioned]), snapshot([customers]));
    expect(diff.tables[0]?.status).toBe("changed");
    expect(describeTableDiff(diff.tables[0]!)).toBe("partitioning changed");
  });

  it("compares views by their query and kind, not their dependencies", () => {
    const view = { name: "active", materialized: false, definition: "SELECT id FROM customers", dependsOn: ["customers"] };
    const views = (v: Partial<typeof view>) => snapshot([], [{ ...view, ...v }]);
    expect(diffSchemas(views({}), views({ dependsOn: [] })).views[0]?.status).toBe("same");
    expect(diffSchemas(views({}), views({ definition: "SELECT 1" })).views[0]?.status).toBe("changed");
    expect(diffSchemas(views({}), views({ materialized: true })).views[0]?.status).toBe("changed");
    expect(diffSchemas(views({}), snapshot([])).views.map((v) => v.status)).toEqual(["added"]);
  });
});
