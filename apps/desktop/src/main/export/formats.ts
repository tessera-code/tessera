import type { DataRecord } from "@tessera/core";
import type { CsvOptions, JsonOptions, SqlDialect, SqlOptions } from "../../shared/ipc";
import { csvLine } from "./csv";

/**
 * A text file format for exports: what comes before the rows, each batch of
 * rows, and what comes after. Formats with fixed columns (CSV, SQL) take them
 * from the first batch; JSON writes each record as it is.
 */
export interface TextFormat {
  encoding: CsvOptions["encoding"];
  fixedColumns: boolean;
  head(columns: string[]): string;
  /** `before` is how many rows earlier batches wrote. */
  rows(columns: string[], records: DataRecord[], before: number): string;
  tail(total: number): string;
}

export function csvFormat(options: CsvOptions): TextFormat {
  return {
    encoding: options.encoding,
    fixedColumns: true,
    head: (columns) => (options.header && columns.length > 0 ? csvLine(columns, options) : ""),
    rows: (columns, records) => {
      let text = "";
      for (const record of records)
        text += csvLine(
          columns.map((c) => record[c]),
          options,
        );
      return text;
    },
    tail: () => "",
  };
}

/**
 * JSON as UTF-8: an array with one object per line, or JSON Lines. Values
 * are already JSON-compatible, and fields are kept as each record has them.
 */
export function jsonFormat(options: JsonOptions): TextFormat {
  const lines = options.style === "lines";
  return {
    encoding: "utf8",
    fixedColumns: false,
    head: () => (lines ? "" : "["),
    rows: (_columns, records, before) => {
      let text = "";
      records.forEach((record, i) => {
        text += lines ? `${JSON.stringify(record)}\n` : `${before + i === 0 ? "\n" : ",\n"}  ${JSON.stringify(record)}`;
      });
      return text;
    },
    tail: (total) => (lines ? "" : total === 0 ? "]\n" : "\n]\n"),
  };
}

/** INSERT statements for `options.table`, several rows each (one for Oracle), in the dialect's quoting. */
export function sqlFormat(options: SqlOptions): TextFormat {
  const { dialect } = options;
  const perStatement = dialect === "oracle" ? 1 : Math.max(1, Math.min(1000, Math.floor(options.rowsPerStatement)));
  const table = qualifiedName(options.table, dialect);
  let prefix = "";
  return {
    encoding: "utf8",
    fixedColumns: true,
    head: (columns) => {
      prefix = `INSERT INTO ${table} (${columns.map((c) => quoteName(c, dialect)).join(", ")}) VALUES`;
      return "";
    },
    rows: (columns, records) => {
      let text = "";
      for (let i = 0; i < records.length; i += perStatement) {
        const group = records.slice(i, i + perStatement);
        const values = group.map((record) => `(${columns.map((c) => sqlLiteral(record[c], dialect)).join(", ")})`);
        text += perStatement === 1 ? `${prefix} ${values[0]};\n` : `${prefix}\n  ${values.join(",\n  ")};\n`;
      }
      return text;
    },
    tail: () => "",
  };
}

/** A name quoted for `dialect`; quotes inside are doubled. */
export function quoteName(name: string, dialect: SqlDialect): string {
  switch (dialect) {
    case "mysql":
      return `\`${name.replaceAll("`", "``")}\``;
    case "sqlserver":
      return `[${name.replaceAll("]", "]]")}]`;
    default:
      return `"${name.replaceAll('"', '""')}"`;
  }
}

/** "schema.table" as two quoted names; a name with no dot as one. */
export function qualifiedName(name: string, dialect: SqlDialect): string {
  return name
    .split(".")
    .map((part) => quoteName(part.trim(), dialect))
    .join(".");
}

/** A value as a SQL literal. Objects and arrays (JSON columns, documents) become JSON text. */
export function sqlLiteral(value: unknown, dialect: SqlDialect): string {
  if (value === null || value === undefined) return "NULL";
  switch (typeof value) {
    case "number":
      return Number.isFinite(value) ? String(value) : "NULL";
    case "bigint":
      return String(value);
    case "boolean":
      return dialect === "sqlserver" || dialect === "oracle" ? (value ? "1" : "0") : value ? "TRUE" : "FALSE";
    case "string":
      return stringLiteral(value, dialect);
    default:
      return stringLiteral(JSON.stringify(value) ?? String(value), dialect);
  }
}

function stringLiteral(text: string, dialect: SqlDialect): string {
  // MySQL reads backslashes in strings as escapes (unless NO_BACKSLASH_ESCAPES is set).
  const escaped = dialect === "mysql" ? text.replaceAll("\\", "\\\\").replaceAll("'", "''") : text.replaceAll("'", "''");
  return dialect === "sqlserver" ? `N'${escaped}'` : `'${escaped}'`;
}

/** Why `options` can't be used, or undefined when they can. */
export function checkSqlOptions(options: SqlOptions): string | undefined {
  const parts = options.table.split(".");
  if (!options.table.trim() || parts.some((p) => !p.trim())) return "Give the name of the table to insert into.";
  if (parts.length > 3) return "A table name has at most three parts: database, schema and table.";
  return undefined;
}

export const EXTENSIONS = { csv: "csv", xlsx: "xlsx", json: "json", sql: "sql" } as const;
