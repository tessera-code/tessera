import { isAbsolute } from "node:path";
import { TesseraError, type ConnectionConfig, type ConnectionField } from "@tessera/core";

export interface SqliteSettings {
  /** Absolute path of the database file. */
  path: string;
  readOnly: boolean;
}

/** File types offered by the file picker. */
export const SQLITE_FILE_FILTERS = [
  { name: "SQLite databases", extensions: ["sqlite", "sqlite3", "db", "db3", "s3db", "sl3"] },
  { name: "All files", extensions: ["*"] },
];

export const connectionFields: ConnectionField[] = [
  {
    key: "path",
    kind: "file",
    label: "Database file",
    required: true,
    placeholder: "Choose a .sqlite or .db file",
    help: "Choose an existing file, or create a new empty database.",
    filters: SQLITE_FILE_FILTERS,
    allowCreate: true,
  },
];

export function parseSettings(config: ConnectionConfig): SqliteSettings {
  const path = config.options["path"];
  if (typeof path !== "string" || !path.trim()) throw new TesseraError("invalid-input", "Choose a database file.");
  if (!isAbsolute(path.trim())) throw new TesseraError("invalid-input", "The database file must be a full path, e.g. chosen with Browse.");
  return { path: path.trim(), readOnly: config.readOnly };
}
