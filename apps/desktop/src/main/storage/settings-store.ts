import { TesseraError } from "@tessera/core";
import { copyFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { fileStamp, readFileIfExists, writeFileAtomic } from "./files";
import { migrateSettings, SettingsTooNewError } from "./migrations";
import { emptySettings, settingsSchema, type Settings } from "./schema";

export const SETTINGS_FILE = "settings.json";

/** Thrown for any change while the store is read-only (see `SettingsStore.warning`). */
export class SettingsReadOnlyError extends TesseraError {
  constructor(reason: string) {
    super("settings-read-only", `${reason} Changes can't be saved.`);
    this.name = "SettingsReadOnlyError";
  }
}

export interface SettingsStoreOptions {
  /** Folder that holds the settings file (Electron's userData folder in the app). */
  dir: string;
  now?: () => Date;
}

/**
 * Loads, migrates and saves `settings.json`.
 *
 * Loading never loses data:
 * - an older file is copied to `settings.v<N>.bak.json` before it is migrated;
 * - a damaged file is renamed to `settings.damaged-<time>.json` and the app
 *   starts with empty settings;
 * - a file from a newer Tessera is left untouched and the store turns
 *   read-only, so it isn't overwritten.
 */
export class SettingsStore {
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly path: string,
    private settings: Settings,
    /** Set when something went wrong while loading that the user should know about. */
    readonly warning: string | undefined,
    private readonly readOnlyReason: string | undefined,
  ) {}

  static async open({ dir, now = () => new Date() }: SettingsStoreOptions): Promise<SettingsStore> {
    const path = join(dir, SETTINGS_FILE);
    const text = await readFileIfExists(path);
    if (text === undefined) return new SettingsStore(path, emptySettings(), undefined, undefined);

    const setAside = async (): Promise<SettingsStore> => {
      const damaged = `settings.damaged-${fileStamp(now())}.json`;
      await rename(path, join(dir, damaged));
      return new SettingsStore(
        path,
        emptySettings(),
        `Your settings file was damaged and has been set aside as ${damaged}. Saved connections could not be loaded.`,
        undefined,
      );
    };

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return setAside();
    }

    let migrated;
    try {
      migrated = migrateSettings(raw);
    } catch (err) {
      if (err instanceof SettingsTooNewError) {
        const reason = "Your settings were saved by a newer version of Tessera.";
        return new SettingsStore(
          path,
          emptySettings(),
          `${reason} Update Tessera to see your saved connections. Until then, changes can't be saved.`,
          reason,
        );
      }
      return setAside();
    }

    const parsed = settingsSchema.safeParse(migrated.settings);
    if (!parsed.success) return setAside();

    const store = new SettingsStore(path, parsed.data, undefined, undefined);
    if (migrated.fromVersion !== parsed.data.schemaVersion) {
      await copyFile(path, join(dir, `settings.v${migrated.fromVersion}.bak.json`));
      await store.save();
    }
    return store;
  }

  get readOnly(): boolean {
    return this.readOnlyReason !== undefined;
  }

  /** Throws `SettingsReadOnlyError` if changes can't be saved. Lets callers fail before touching other files. */
  assertWritable(): void {
    if (this.readOnlyReason) throw new SettingsReadOnlyError(this.readOnlyReason);
  }

  /** A copy of the current settings; changing it has no effect. Use `update`. */
  get(): Settings {
    return structuredClone(this.settings);
  }

  /**
   * Applies `change` to a copy of the settings and saves the result. Updates
   * run one at a time, in order; if saving fails, nothing changes in memory.
   */
  update(change: (draft: Settings) => void): Promise<Settings> {
    const run = async (): Promise<Settings> => {
      if (this.readOnlyReason) throw new SettingsReadOnlyError(this.readOnlyReason);
      const draft = structuredClone(this.settings);
      change(draft);
      const next = settingsSchema.parse(draft);
      await writeFileAtomic(this.path, serialize(next));
      this.settings = next;
      return structuredClone(next);
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private save(): Promise<void> {
    return writeFileAtomic(this.path, serialize(this.settings));
  }
}

function serialize(settings: Settings): string {
  return `${JSON.stringify(settings, null, 2)}\n`;
}
