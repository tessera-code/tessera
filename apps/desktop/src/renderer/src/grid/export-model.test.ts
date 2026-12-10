import { describe, expect, it } from "vitest";
import {
  DEFAULT_CSV_OPTIONS,
  exportFileName,
  exportOptions,
  exportProblem,
  formatBytes,
  loadCsvOptions,
  loadExportSettings,
  nullTextProblem,
  progressFraction,
  progressText,
  saveCsvOptions,
  saveExportSettings,
} from "./export-model";

function memoryStorage(initial?: string) {
  let value: string | null = initial ?? null;
  return {
    getItem: () => value,
    setItem: (_: string, v: string) => void (value = v),
  };
}

describe("CSV export options", () => {
  it("remembers the last options, and ignores anything it doesn't understand", () => {
    const storage = memoryStorage();
    expect(loadCsvOptions(storage)).toEqual(DEFAULT_CSV_OPTIONS);
    saveCsvOptions({ delimiter: ";", header: false, encoding: "utf8-bom", nullText: "NULL" }, storage);
    expect(loadCsvOptions(storage)).toEqual({ delimiter: ";", header: false, encoding: "utf8-bom", nullText: "NULL" });
    expect(loadCsvOptions(memoryStorage('{"delimiter":"x","header":"yes","encoding":"ebcdic","nullText":7}'))).toEqual(DEFAULT_CSV_OPTIONS);
    expect(loadCsvOptions(memoryStorage("not json"))).toEqual(DEFAULT_CSV_OPTIONS);
  });

  it("explains NULL text that would break the file", () => {
    expect(nullTextProblem(DEFAULT_CSV_OPTIONS)).toBeUndefined();
    expect(nullTextProblem({ ...DEFAULT_CSV_OPTIONS, nullText: "\\N" })).toBeUndefined();
    expect(nullTextProblem({ ...DEFAULT_CSV_OPTIONS, nullText: "a,b" })).toMatch(/delimiter/);
    expect(nullTextProblem({ ...DEFAULT_CSV_OPTIONS, delimiter: ";", nullText: "a,b" })).toBeUndefined();
    expect(nullTextProblem({ ...DEFAULT_CSV_OPTIONS, nullText: '"' })).toMatch(/quotes/);
    expect(nullTextProblem({ ...DEFAULT_CSV_OPTIONS, nullText: "NULL " })).toMatch(/space/);
  });
});

describe("export names and progress", () => {
  it("names the file after the table, or the time for a query result", () => {
    expect(exportFileName("orders")).toBe("orders");
    expect(exportFileName(undefined, new Date(2026, 11, 3, 9, 5))).toBe("query-result-2026-12-03-0905");
  });

  it("describes progress", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(45 * 1024 * 1024)).toBe("45 MB");
    expect(progressText(1, 10)).toBe("1 row · 10 B");
    expect(progressText(12_000, 2048, 1_000_000)).toBe("12,000 rows of about 1,000,000 · 2 KB");
    // An estimate that turned out low isn't shown.
    expect(progressText(12_000, 2048, 10_000)).toBe("12,000 rows · 2 KB");
    expect(progressFraction(250, 1000)).toBe(0.25);
    expect(progressFraction(2000, 1000)).toBe(1);
    expect(progressFraction(10)).toBeUndefined();
  });
});

describe("export settings", () => {
  const memory = () => {
    const items = new Map<string, string>();
    return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
  };

  it("remembers the format and each format's options, and falls back on bad values", () => {
    const storage = memory();
    expect(loadExportSettings(storage).format).toBe("csv");
    const settings = { ...loadExportSettings(storage), format: "sql" as const, sql: { dialect: "mysql" as const, rowsPerStatement: 50 } };
    saveExportSettings(settings, storage);
    expect(loadExportSettings(storage)).toEqual(settings);
    storage.setItem("tessera.exportSettings", JSON.stringify({ format: "pdf", sql: { dialect: "db2", rowsPerStatement: 5000 } }));
    expect(loadExportSettings(storage)).toMatchObject({ format: "csv", sql: { dialect: "postgres", rowsPerStatement: 100 } });
  });

  it("builds the request's options, and checks the table name for SQL", () => {
    const settings = { ...loadExportSettings(memory()), format: "sql" as const };
    expect(exportOptions(settings, " orders ")).toEqual({ format: "sql", sql: { dialect: "postgres", rowsPerStatement: 100, table: "orders" } });
    expect(exportProblem(settings, "")).toMatch(/name of the table/);
    expect(exportProblem(settings, "public.orders")).toBeUndefined();
    expect(exportOptions({ ...settings, format: "xlsx" }, "x")).toEqual({ format: "xlsx", xlsx: { header: true } });
    expect(progressText(5, 0)).toBe("5 rows");
  });
});
