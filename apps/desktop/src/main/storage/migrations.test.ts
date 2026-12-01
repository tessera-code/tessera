import { describe, expect, it } from "vitest";
import { migrateSettings, SettingsFormatError, SettingsTooNewError, type Migration } from "./migrations";

const steps: Record<number, Migration> = {
  1: (s) => ({ ...s, schemaVersion: 2, preferences: { theme: "system" } }),
  2: (s) => ({ ...s, schemaVersion: 3, renamed: s["connections"] }),
};

describe("migrateSettings", () => {
  it("returns a current file unchanged", () => {
    const raw = { schemaVersion: 3, connections: [] };
    expect(migrateSettings(raw, 3, steps)).toEqual({ settings: raw, fromVersion: 3 });
  });

  it("runs every step in order from an old version", () => {
    const { settings, fromVersion } = migrateSettings({ schemaVersion: 1, connections: ["a"] }, 3, steps);
    expect(fromVersion).toBe(1);
    expect(settings).toEqual({ schemaVersion: 3, connections: ["a"], renamed: ["a"], preferences: { theme: "system" } });
  });

  it("refuses a file from a newer version", () => {
    expect(() => migrateSettings({ schemaVersion: 4 }, 3, steps)).toThrow(SettingsTooNewError);
  });

  it.each([null, [], "text", { connections: [] }, { schemaVersion: 0 }, { schemaVersion: 1.5 }, { schemaVersion: "1" }])(
    "rejects a file without a valid schemaVersion: %j",
    (raw) => {
      expect(() => migrateSettings(raw, 3, steps)).toThrow(SettingsFormatError);
    },
  );

  it("fails when a step is missing", () => {
    expect(() => migrateSettings({ schemaVersion: 1 }, 3, { 2: steps[2]! })).toThrow(/No migration from settings version 1/);
  });

  it("fails when a step forgets to bump the version", () => {
    expect(() => migrateSettings({ schemaVersion: 1 }, 2, { 1: (s) => s })).toThrow(/did not set schemaVersion 2/);
  });
});
