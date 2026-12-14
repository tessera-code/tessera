import { describe, expect, it } from "vitest";
import { ALL_FEATURES, FEATURE_GROUPS } from "./features";

describe("the feature list", () => {
  it("has free and paid features, each named once", () => {
    const names = ALL_FEATURES.map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
    expect(ALL_FEATURES.some((f) => f.paid)).toBe(true);
    expect(ALL_FEATURES.some((f) => !f.paid)).toBe(true);
    expect(FEATURE_GROUPS.every((g) => g.features.length > 0)).toBe(true);
  });

  it("lists the paid features from ADR 0002", () => {
    const paid = ALL_FEATURES.filter((f) => f.paid).map((f) => f.name.toLowerCase()).join(" | ");
    for (const word of ["create", "import", "export", "schema compare", "er diagrams", "saved-query", "ai ", "replication", "backup", "user management"]) {
      expect(paid, word).toContain(word);
    }
  });
});
