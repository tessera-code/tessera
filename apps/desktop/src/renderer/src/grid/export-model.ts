import type { CsvOptions, ExportFormat, ExportOptions, JsonOptions, SqlDialect, XlsxOptions } from "../../../shared/ipc";

export const DEFAULT_CSV_OPTIONS: CsvOptions = { delimiter: ",", header: true, encoding: "utf8", nullText: "" };

export const DELIMITERS: { value: CsvOptions["delimiter"]; label: string }[] = [
  { value: ",", label: "Comma ( , )" },
  { value: ";", label: "Semicolon ( ; )" },
  { value: "\t", label: "Tab" },
  { value: "|", label: "Pipe ( | )" },
];

export const ENCODINGS: { value: CsvOptions["encoding"]; label: string }[] = [
  { value: "utf8", label: "UTF-8" },
  { value: "utf8-bom", label: "UTF-8 with BOM (opens correctly in Excel)" },
  { value: "utf16le", label: "UTF-16 LE" },
  { value: "latin1", label: "Latin-1 (ISO 8859-1)" },
];

const STORAGE_KEY = "tessera.csvExportOptions";

/** The options used last time, or the defaults. */
export function loadCsvOptions(storage: Pick<Storage, "getItem"> = localStorage): CsvOptions {
  try {
    const saved = JSON.parse(storage.getItem(STORAGE_KEY) ?? "null") as Partial<CsvOptions> | null;
    if (!saved || typeof saved !== "object") return DEFAULT_CSV_OPTIONS;
    return {
      delimiter: DELIMITERS.some((d) => d.value === saved.delimiter) ? saved.delimiter! : DEFAULT_CSV_OPTIONS.delimiter,
      header: typeof saved.header === "boolean" ? saved.header : DEFAULT_CSV_OPTIONS.header,
      encoding: ENCODINGS.some((e) => e.value === saved.encoding) ? saved.encoding! : DEFAULT_CSV_OPTIONS.encoding,
      nullText: typeof saved.nullText === "string" && saved.nullText.length <= 20 ? saved.nullText : DEFAULT_CSV_OPTIONS.nullText,
    };
  } catch {
    return DEFAULT_CSV_OPTIONS;
  }
}

export function saveCsvOptions(options: CsvOptions, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(options));
  } catch {
    // Storage full or unavailable: remembering options is a convenience.
  }
}

/** Why the NULL text can't be used with these options (the main process checks the same). */
export function nullTextProblem({ delimiter, nullText }: CsvOptions): string | undefined {
  if (nullText.length > 20) return "Use at most 20 characters.";
  if (nullText.includes(delimiter)) return "It can't contain the delimiter.";
  if (/["\r\n]/.test(nullText)) return "It can't contain quotes or line breaks.";
  if (nullText !== nullText.trim()) return "It can't start or end with a space.";
  return undefined;
}

/** "orders" for a table; dates keep query results apart. The format adds the extension. */
export function exportFileName(name: string | undefined, now = new Date()): string {
  if (name) return name;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `query-result-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

export const FORMATS: { value: ExportFormat; label: string; help: string }[] = [
  { value: "csv", label: "CSV", help: "Plain text that every spreadsheet and database can read." },
  { value: "xlsx", label: "Excel", help: "An .xlsx workbook. Numbers and true/false keep their type." },
  { value: "json", label: "JSON", help: "Objects with each row's fields, nested values included." },
  { value: "sql", label: "SQL", help: "INSERT statements, to load the rows into another database." },
];

export const DIALECTS: { value: SqlDialect; label: string }[] = [
  { value: "postgres", label: "PostgreSQL" },
  { value: "mysql", label: "MySQL / MariaDB" },
  { value: "sqlserver", label: "SQL Server" },
  { value: "oracle", label: "Oracle" },
  { value: "sqlite", label: "SQLite" },
];

/** Everything the export dialog remembers between exports. */
export interface ExportSettings {
  format: ExportFormat;
  csv: CsvOptions;
  xlsx: XlsxOptions;
  json: JsonOptions;
  sql: { dialect: SqlDialect; rowsPerStatement: number };
}

const SETTINGS_KEY = "tessera.exportSettings";

export function loadExportSettings(storage: Pick<Storage, "getItem"> = localStorage): ExportSettings {
  const csv = loadCsvOptions(storage);
  const defaults: ExportSettings = { format: "csv", csv, xlsx: { header: true }, json: { style: "array" }, sql: { dialect: "postgres", rowsPerStatement: 100 } };
  try {
    const saved = JSON.parse(storage.getItem(SETTINGS_KEY) ?? "null") as Partial<ExportSettings> | null;
    if (!saved || typeof saved !== "object") return defaults;
    const rows = Number(saved.sql?.rowsPerStatement);
    return {
      format: FORMATS.some((f) => f.value === saved.format) ? saved.format! : "csv",
      csv,
      xlsx: { header: typeof saved.xlsx?.header === "boolean" ? saved.xlsx.header : true },
      json: { style: saved.json?.style === "lines" ? "lines" : "array" },
      sql: {
        dialect: DIALECTS.some((d) => d.value === saved.sql?.dialect) ? saved.sql!.dialect : "postgres",
        rowsPerStatement: Number.isInteger(rows) && rows >= 1 && rows <= 1000 ? rows : 100,
      },
    };
  } catch {
    return defaults;
  }
}

export function saveExportSettings(settings: ExportSettings, storage: Pick<Storage, "setItem"> = localStorage): void {
  saveCsvOptions(settings.csv, storage);
  try {
    storage.setItem(SETTINGS_KEY, JSON.stringify({ format: settings.format, xlsx: settings.xlsx, json: settings.json, sql: settings.sql }));
  } catch {
    // As for CSV options: remembering is a convenience.
  }
}

/** What the main process gets for the chosen format; SQL inserts into `table`. */
export function exportOptions(settings: ExportSettings, table: string): ExportOptions {
  switch (settings.format) {
    case "csv":
      return { format: "csv", csv: settings.csv };
    case "xlsx":
      return { format: "xlsx", xlsx: settings.xlsx };
    case "json":
      return { format: "json", json: settings.json };
    case "sql":
      return { format: "sql", sql: { ...settings.sql, table: table.trim() } };
  }
}

/** Why the export can't start yet, or undefined (the main process checks the same). */
export function exportProblem(settings: ExportSettings, table: string): string | undefined {
  if (settings.format === "csv") return nullTextProblem(settings.csv);
  if (settings.format === "sql") {
    const parts = table.split(".");
    if (!table.trim() || parts.some((p) => !p.trim())) return "Give the name of the table to insert into.";
    if (parts.length > 3) return "A table name has at most three parts: database, schema and table.";
  }
  return undefined;
}

/** "1.2 MB" */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString(undefined, { maximumFractionDigits: value < 10 ? 1 : 0 })} ${units[unit]}`;
}

/** "12,000 rows · 1.2 MB", with how far along when the total is roughly known. */
export function progressText(rows: number, bytes: number, approximateTotal?: number): string {
  const count = `${rows.toLocaleString()} ${rows === 1 ? "row" : "rows"}`;
  const of = approximateTotal && approximateTotal >= rows ? ` of about ${approximateTotal.toLocaleString()}` : "";
  return bytes > 0 ? `${count}${of} · ${formatBytes(bytes)}` : `${count}${of}`;
}

/** 0–1 when the total is roughly known (tables report an estimate), else undefined. */
export function progressFraction(rows: number, approximateTotal?: number): number | undefined {
  if (!approximateTotal || approximateTotal <= 0) return undefined;
  return Math.min(1, rows / approximateTotal);
}
