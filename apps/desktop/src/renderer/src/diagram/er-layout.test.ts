import { describe, expect, it } from "vitest";
import type { ObjectInfo, ObjectRef } from "@tessera/core";
import { HEADER_HEIGHT, layoutDiagram, linkGeometry, ROW_HEIGHT, type Box } from "./er-layout";
import { buildDiagram, tableKey } from "./er-model";

const schema: ObjectRef = { path: ["db", "s"], kind: "schema" };
const t = (name: string): ObjectRef => ({ path: ["db", "s", name], kind: "table" });
const field = (name: string, isPrimaryKey = false) => ({ name, type: "integer", nullable: true, isPrimaryKey });

function table(name: string, fields: string[], refs: [string, string, string][] = []): ObjectInfo {
  return {
    ref: t(name),
    fields: fields.map((f, i) => field(f, i === 0)),
    keyFields: [fields[0]!],
    foreignKeys: refs.map(([column, other, otherColumn]) => ({ name: `${name}_${column}_fkey`, fields: [column], references: t(other), referencedFields: [otherColumn] })),
  };
}

const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe("layoutDiagram", () => {
  it("puts referenced tables left of the tables referring to them, and loose tables underneath", () => {
    const diagram = buildDiagram(schema, [
      table("customers", ["id", "name"]),
      table("orders", ["id", "customer_id", "note"], [["customer_id", "customers", "id"]]),
      table("settings", ["key", "value"]),
    ]);
    const layout = layoutDiagram(diagram, false);
    const customers = layout.boxes.get(tableKey(t("customers")))!;
    const orders = layout.boxes.get(tableKey(t("orders")))!;
    const settings = layout.boxes.get(tableKey(t("settings")))!;
    expect(customers.x + customers.width).toBeLessThan(orders.x);
    expect(settings.y).toBeGreaterThan(Math.max(customers.y + customers.height, orders.y + orders.height));
    expect(orders.height).toBe(HEADER_HEIGHT + 3 * ROW_HEIGHT + 6);
    expect(layout.width).toBeGreaterThanOrEqual(orders.x + orders.width);
  });

  it("shows only key columns when asked", () => {
    const diagram = buildDiagram(schema, [table("a", ["id", "x", "y"]), table("b", ["id", "a_id", "z"], [["a_id", "a", "id"]])]);
    const layout = layoutDiagram(diagram, true);
    expect(layout.rows.get(tableKey(t("a")))!.map((f) => f.name)).toEqual(["id"]);
    expect(layout.rows.get(tableKey(t("b")))!.map((f) => f.name)).toEqual(["id", "a_id"]);
  });

  it("lays out 50 tables without overlaps", () => {
    const infos = Array.from({ length: 50 }, (_, i) =>
      table(
        `t${i}`,
        ["id", "parent_id", "other_id", "name", "created"],
        [
          ...(i > 0 ? [["parent_id", `t${Math.floor((i - 1) / 3)}`, "id"] as [string, string, string]] : []),
          ...(i % 7 === 3 ? [["other_id", `t${(i * 5) % 50}`, "id"] as [string, string, string]] : []),
        ],
      ),
    );
    const layout = layoutDiagram(buildDiagram(schema, infos), false);
    const boxes = [...layout.boxes.values()];
    expect(boxes).toHaveLength(50);
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) expect(overlaps(boxes[i]!, boxes[j]!)).toBe(false);
  });
});

describe("linkGeometry", () => {
  it("joins the referring column's row to the referenced column's row, on facing sides", () => {
    const diagram = buildDiagram(schema, [table("a", ["id"]), table("b", ["id", "a_id"], [["a_id", "a", "id"]])]);
    const layout = layoutDiagram(diagram, false);
    const a = layout.boxes.get(tableKey(t("a")))!;
    const b = layout.boxes.get(tableKey(t("b")))!;
    const g = linkGeometry(diagram.links[0]!, layout)!;
    expect(g.from).toEqual({ x: b.x, y: b.y + HEADER_HEIGHT + ROW_HEIGHT * 1.5, side: -1 });
    expect(g.to).toEqual({ x: a.x + a.width, y: a.y + HEADER_HEIGHT + ROW_HEIGHT / 2, side: 1 });
    expect(g.path.startsWith(`M ${b.x} `)).toBe(true);
  });

  it("loops a table referring to itself on its right", () => {
    const diagram = buildDiagram(schema, [table("node", ["id", "parent"], [["parent", "node", "id"]])]);
    const layout = layoutDiagram(diagram, false);
    const box = layout.boxes.get(tableKey(t("node")))!;
    const g = linkGeometry(diagram.links[0]!, layout)!;
    expect(g.from.side).toBe(1);
    expect(g.to.side).toBe(1);
    expect(g.from.x).toBe(box.x + box.width);
  });
});
