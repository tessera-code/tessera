import { describe, expect, it } from "vitest";
import type { AdapterCapabilities, ObjectInfo, ObjectRef } from "@tessera/core";
import { buildDiagram, canDiagram, describeDiagram, exportName, neighbours, relativeName, ROOT, tableKey } from "./er-model";

const schema: ObjectRef = { path: ["shop", "public"], kind: "schema" };
const t = (name: string, s = "public"): ObjectRef => ({ path: ["shop", s, name], kind: "table" });
const field = (name: string, isPrimaryKey = false) => ({ name, type: "integer", nullable: !isPrimaryKey, isPrimaryKey });

const customers: ObjectInfo = { ref: t("customers"), fields: [field("id", true)], keyFields: ["id"], foreignKeys: [] };
const orders: ObjectInfo = {
  ref: t("orders"),
  fields: [field("id", true), field("customer_id"), field("auditor")],
  keyFields: ["id"],
  foreignKeys: [
    { name: "orders_customer_fkey", fields: ["customer_id"], references: t("customers"), referencedFields: ["id"] },
    { name: "orders_auditor_fkey", fields: ["auditor"], references: t("staff", "hr"), referencedFields: ["id"] },
  ],
};
const lines: ObjectInfo = {
  ref: t("lines"),
  fields: [field("order_id", true), field("parent")],
  keyFields: ["order_id"],
  foreignKeys: [
    { name: "lines_order_fkey", fields: ["order_id"], references: t("orders"), referencedFields: ["id"] },
    { name: "lines_parent_fkey", fields: ["parent"], references: t("lines"), referencedFields: ["order_id"] },
  ],
};

describe("buildDiagram", () => {
  it("links tables in the diagram and counts keys to tables outside it", () => {
    const diagram = buildDiagram(schema, [customers, orders, lines]);
    expect(diagram.tables.map((x) => x.name)).toEqual(["customers", "orders", "lines"]);
    expect(diagram.links.map((l) => [l.name, l.from, l.to])).toEqual([
      ["orders_customer_fkey", tableKey(t("orders")), tableKey(t("customers"))],
      ["lines_order_fkey", tableKey(t("lines")), tableKey(t("orders"))],
      ["lines_parent_fkey", tableKey(t("lines")), tableKey(t("lines"))],
    ]);
    expect(diagram.hiddenLinks).toBe(1);
    expect(describeDiagram(diagram)).toBe("3 tables, 3 relationships, 1 foreign key to tables not shown");
  });

  it("leaves out tables not included, and the links to them", () => {
    const diagram = buildDiagram(schema, [customers, orders, lines], new Set([tableKey(t("orders")), tableKey(t("lines"))]));
    expect(diagram.tables.map((x) => x.name)).toEqual(["orders", "lines"]);
    expect(diagram.links.map((l) => l.name)).toEqual(["lines_order_fkey", "lines_parent_fkey"]);
    expect(diagram.hiddenLinks).toBe(2);
  });

  it("finds a table's neighbours either way", () => {
    const diagram = buildDiagram(schema, [customers, orders, lines]);
    expect([...neighbours(diagram, tableKey(t("orders")))].sort()).toEqual([tableKey(t("customers")), tableKey(t("lines")), tableKey(t("orders"))].sort());
    expect(describeDiagram(buildDiagram(schema, [customers]))).toBe("1 table, 0 relationships");
  });
});

describe("names", () => {
  it("names a table relative to where it's seen from", () => {
    expect(relativeName(schema, t("orders"))).toBe("orders");
    expect(relativeName(t("orders"), t("staff", "hr"))).toBe("hr.staff");
    expect(relativeName(ROOT, { path: ["notes"], kind: "table" })).toBe("notes");
  });

  it("makes a file name from the schema, or the connection for SQLite", () => {
    expect(exportName("Local", schema, "svg")).toBe("shop.public ER diagram.svg");
    expect(exportName("my:db", ROOT, "png")).toBe("my_db ER diagram.png");
  });
});

describe("canDiagram", () => {
  const relational = (schemas: boolean) => ({ model: "relational", schemas }) as AdapterCapabilities;
  it("offers diagrams on nodes that hold tables", () => {
    expect(canDiagram(schema, relational(true))).toBe(true);
    expect(canDiagram({ path: ["shop"], kind: "database" }, relational(true))).toBe(false);
    expect(canDiagram({ path: ["shop"], kind: "database" }, relational(false))).toBe(true);
    expect(canDiagram({ path: ["shop"], kind: "database" }, { model: "document", schemas: false } as AdapterCapabilities)).toBe(false);
    expect(canDiagram(t("orders"), relational(true))).toBe(false);
  });
});
