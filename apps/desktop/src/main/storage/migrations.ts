import { CURRENT_SCHEMA_VERSION } from "./schema";

type RawSettings = Record<string, unknown>;

/**
 * Upgrades a settings file one version at a time. `migrations[n]` turns a
 * version-n file into a version-(n+1) file and must set the new
 * `schemaVersion`. Steps are never edited once released, only added.
 *
 * Example step for a future version 2 (upgrades version 1 files):
 *   1: (s) =>({ ...s, schemaVersion: 2, preferences: { theme: "system", ...s.preferences } }),
 */
export type Migration = (settings: RawSettings) => RawSettings;

export const migrations: Readonly<Record<number, Migration>> = {};

/** The file was written by a newer Tessera, e.g. after switching from beta back to stable. */
export class SettingsTooNewError extends Error {
  constructor(readonly fileVersion: number) {
    super(`Settings were saved by a newer version of Tessera (format ${fileVersion}).`);
    this.name = "SettingsTooNewError";
  }
}

/** The file has no usable `schemaVersion`, or a migration step is missing. */
export class SettingsFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsFormatError";
  }
}

export interface MigrationResult {
  settings: RawSettings;
  /** The version the file had before migrating. */
  fromVersion: number;
}

export function migrateSettings(
  raw: unknown,
  targetVersion: number = CURRENT_SCHEMA_VERSION,
  steps: Readonly<Record<number, Migration>> = migrations,
): MigrationResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new SettingsFormatError("Settings file is not a JSON object.");
  }
  const fromVersion = (raw as RawSettings)["schemaVersion"];
  if (typeof fromVersion !== "number" || !Number.isInteger(fromVersion) || fromVersion < 1) {
    throw new SettingsFormatError("Settings file has no valid schemaVersion.");
  }
  if (fromVersion > targetVersion) throw new SettingsTooNewError(fromVersion);

  let settings = raw as RawSettings;
  for (let version = fromVersion; version < targetVersion; version++) {
    const step = steps[version];
    if (!step) throw new SettingsFormatError(`No migration from settings version ${version}.`);
    settings = step(settings);
    if (settings["schemaVersion"] !== version + 1) {
      throw new SettingsFormatError(`Migration from version ${version} did not set schemaVersion ${version + 1}.`);
    }
  }
  return { settings, fromVersion };
}
