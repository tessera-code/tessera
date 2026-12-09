import { describe, expect, it } from "vitest";
import type { DiffStatus } from "@tessera/core";
import type { ComparedObject } from "../../../shared/ipc";
import { defaultSourceSchema, objectKey, summarize, visibleObjects } from "./compare-model";

const object = (name: string, status: DiffStatus, kind: "table" | "view" = "table"): ComparedObject => ({ kind, name, status, summary: "" });

describe("compare model", () => {
  it("lists differences, and unchanged objects only when asked", () => {
    const objects = [object("a", "same"), object("b", "added"), object("v", "removed", "view")];
    expect(visibleObjects(objects, false).map(objectKey)).toEqual(["table:b", "view:v"]);
    expect(visibleObjects(objects, true)).toHaveLength(3);
  });

  it("sums up what the script does", () => {
    expect(summarize([])).toBe("Both schemas are empty.");
    expect(summarize([object("a", "same")])).toBe("No differences: 1 object is the same.");
    expect(summarize([object("a", "same"), object("b", "same")])).toBe("No differences: 2 objects are the same.");
    expect(summarize([object("a", "changed")])).toBe("1 difference: 1 to alter.");
    expect(summarize([object("a", "removed"), object("b", "added"), object("c", "changed"), object("d", "same")])).toBe(
      "3 differences: 1 to create, 1 to alter, 1 to drop. 1 the same.",
    );
  });

  it("suggests a schema to compare with", () => {
    // In the same database, any other schema.
    expect(defaultSourceSchema(["public", "staging"], { schema: "public", sameDatabase: true })).toBe("staging");
    expect(defaultSourceSchema(["public"], { schema: "public", sameDatabase: true })).toBe("public");
    // Elsewhere, the schema of the same name.
    expect(defaultSourceSchema(["audit", "public"], { schema: "public", sameDatabase: false })).toBe("public");
    expect(defaultSourceSchema(["audit"], { schema: "public", sameDatabase: false })).toBe("audit");
    expect(defaultSourceSchema([], { schema: "public", sameDatabase: false })).toBeUndefined();
  });
});
