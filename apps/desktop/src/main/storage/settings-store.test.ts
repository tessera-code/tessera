import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CURRENT_SCHEMA_VERSION } from "./schema";
import { SETTINGS_FILE, SettingsReadOnlyError, SettingsStore } from "./settings-store";
import { tempDir } from "./test-helpers";

const connection = {
  id: "6f1c2c7e-8d1b-4f6a-9b0e-2a7c1d3e4f5a",
  name: "Local Postgres",
  engine: "postgres",
  options: { host: "localhost", port: 5432 },
  readOnly: false,
} as const;

let dir: string;
let cleanup: () => Promise<void>;
const now = () => new Date("2026-12-01T10:00:00.000Z");

beforeEach(async () => ({ dir, cleanup } = await tempDir()));
afterEach(() => cleanup());

const settingsPath = () => join(dir, SETTINGS_FILE);
const readJson = async (file = SETTINGS_FILE) => JSON.parse(await readFile(join(dir, file), "utf8"));

describe("SettingsStore", () => {
  it("starts empty when there is no file, without creating one", async () => {
    const store = await SettingsStore.open({ dir });
    expect(store.get().connections).toEqual([]);
    expect(store.warning).toBeUndefined();
    expect(await readdir(dir)).toEqual([]);
  });

  it("saves changes and loads them again", async () => {
    const store = await SettingsStore.open({ dir });
    await store.update((s) => {
      s.connections.push({ ...connection, options: { ...connection.options } });
    });

    const reopened = await SettingsStore.open({ dir });
    expect(reopened.get().connections).toEqual([connection]);
    expect((await readJson()).schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("does not let callers change settings without update()", async () => {
    const store = await SettingsStore.open({ dir });
    store.get().connections.push({ ...connection, options: {} });
    expect(store.get().connections).toEqual([]);
  });

  it("keeps the old settings when an update is invalid", async () => {
    const store = await SettingsStore.open({ dir });
    await expect(
      store.update((s) => {
        s.connections.push({ ...connection, options: {}, name: "" });
      }),
    ).rejects.toThrow();
    expect(store.get().connections).toEqual([]);
  });

  it("runs concurrent updates one after another", async () => {
    const store = await SettingsStore.open({ dir });
    const ids = ["a", "b", "c", "d"].map((x) => connection.id.replace(/^./, x));
    await Promise.all(
      ids.map((id) =>
        store.update((s) => {
          s.connections.push({ ...connection, options: {}, id });
        }),
      ),
    );
    expect((await readJson()).connections.map((c: { id: string }) => c.id)).toEqual(ids);
  });

  it("sets a damaged file aside and starts empty", async () => {
    await writeFile(settingsPath(), "{ not json");
    const store = await SettingsStore.open({ dir, now });

    expect(store.get().connections).toEqual([]);
    expect(store.warning).toMatch(/damaged/);
    expect(await readdir(dir)).toEqual(["settings.damaged-2026-12-01T10-00-00-000Z.json"]);
  });

  it("sets aside a file that doesn't match the schema", async () => {
    await writeFile(settingsPath(), JSON.stringify({ schemaVersion: 1, connections: "nope", preferences: {} }));
    const store = await SettingsStore.open({ dir, now });
    expect(store.warning).toMatch(/damaged/);
    expect(await readdir(dir)).toContain("settings.damaged-2026-12-01T10-00-00-000Z.json");
  });

  it("leaves a file from a newer version untouched and becomes read-only", async () => {
    const newer = JSON.stringify({ schemaVersion: CURRENT_SCHEMA_VERSION + 1, connections: [], somethingNew: true });
    await writeFile(settingsPath(), newer);
    const store = await SettingsStore.open({ dir });

    expect(store.readOnly).toBe(true);
    expect(store.warning).toMatch(/newer version/);
    await expect(store.update(() => undefined)).rejects.toThrow(SettingsReadOnlyError);
    expect(() => store.assertWritable()).toThrow(SettingsReadOnlyError);
    expect(await readFile(settingsPath(), "utf8")).toBe(newer);
  });
});
