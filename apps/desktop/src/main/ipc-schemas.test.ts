import { describe, expect, it } from "vitest";
import type { ImportRequest } from "../shared/ipc";
import { importRequestSchema } from "./ipc-schemas";

const request: ImportRequest = {
  requestId: "22222222-2222-4222-8222-222222222222",
  connectionId: "11111111-1111-4111-8111-111111111111",
  fileId: "33333333-3333-4333-8333-333333333333",
  options: { header: true, sheet: "Orders" },
  destination: { kind: "new", parent: { path: ["db", "public"], kind: "schema" }, name: "sales" },
  columns: [{ source: 0, target: "id", kind: "integer", type: "bigint" }],
};

describe("importRequestSchema", () => {
  it("accepts a new table in a schema, or at the top of a SQLite database", () => {
    expect(importRequestSchema.safeParse(request).success).toBe(true);
    const sqlite = { ...request, destination: { kind: "new", parent: { path: [], kind: "database" }, name: "sales" } };
    expect(importRequestSchema.safeParse(sqlite).success).toBe(true);
  });

  it("refuses an existing table without a path, unknown kinds and extra fields", () => {
    expect(importRequestSchema.safeParse({ ...request, destination: { kind: "existing", target: { path: [], kind: "table" } } }).success).toBe(false);
    expect(importRequestSchema.safeParse({ ...request, columns: [{ source: 0, target: "id", kind: "money" }] }).success).toBe(false);
    expect(importRequestSchema.safeParse({ ...request, path: "C:/secret.csv" }).success).toBe(false);
    expect(importRequestSchema.safeParse({ ...request, columns: [] }).success).toBe(false);
  });
});
