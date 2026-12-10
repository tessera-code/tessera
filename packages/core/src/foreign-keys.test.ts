import { describe, expect, it } from "vitest";
import { groupForeignKeys } from "./foreign-keys.js";

describe("groupForeignKeys", () => {
  const customers = { path: ["shop", "customers"], kind: "table" as const };
  const orders = { path: ["shop", "orders"], kind: "table" as const };

  it("gathers each key's columns in order, keeping keys in the order they came", () => {
    expect(
      groupForeignKeys([
        { name: "fk_order", field: "order_id", references: orders, referencedField: "id" },
        { name: "fk_order", field: "order_line", references: orders, referencedField: "line" },
        { name: "fk_customer", field: "customer_id", references: customers, referencedField: "id" },
      ]),
    ).toEqual([
      { name: "fk_order", fields: ["order_id", "order_line"], references: orders, referencedFields: ["id", "line"] },
      { name: "fk_customer", fields: ["customer_id"], references: customers, referencedFields: ["id"] },
    ]);
  });

  it("returns nothing for no rows", () => {
    expect(groupForeignKeys([])).toEqual([]);
  });
});
