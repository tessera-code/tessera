import { describe, expect, it } from "vitest";
import type { ObjectInfo, ObjectRef } from "@tessera/core";
import { approximateMeasure, layoutDiagram } from "./er-layout";
import { buildDiagram } from "./er-model";
import { diagramSvg, pngScale } from "./er-export";

const schema: ObjectRef = { path: ["db", "s"], kind: "schema" };
const t = (name: string): ObjectRef => ({ path: ["db", "s", name], kind: "table" });

describe("diagramSvg", () => {
  it("makes a standalone SVG of the whole diagram, in fixed colours", () => {
    const infos: ObjectInfo[] = [
      { ref: t("customers"), fields: [{ name: "id", type: "integer", nullable: false, isPrimaryKey: true }], keyFields: ["id"] },
      {
        ref: t("orders"),
        fields: [
          { name: "id", type: "integer", nullable: false, isPrimaryKey: true },
          { name: "customer_id", type: "integer", nullable: true, isPrimaryKey: false },
        ],
        keyFields: ["id"],
        foreignKeys: [{ name: "orders_customer_fkey", fields: ["customer_id"], references: t("customers"), referencedFields: ["id"] }],
      },
    ];
    const diagram = buildDiagram(schema, infos);
    const layout = layoutDiagram(diagram, false);
    const svg = diagramSvg(diagram, layout, approximateMeasure);
    expect(svg.text.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg.width).toBe(Math.ceil(layout.width + 48));
    expect(svg.text).toContain(">customer_id</text>");
    expect(svg.text).toContain("orders (customer_id) → customers (id): orders_customer_fkey");
    // Nothing that only resolves inside the app.
    expect(svg.text).not.toContain("var(--");
  });
});

describe("pngScale", () => {
  it("doubles small pictures and shrinks huge ones to what a canvas can hold", () => {
    expect(pngScale(1000, 800)).toBe(2);
    expect(pngScale(20_000, 1000)).toBeCloseTo(16_384 / 20_000);
    expect(12_000 * 12_000 * pngScale(12_000, 12_000) ** 2).toBeLessThanOrEqual(100_000_001);
  });
});
