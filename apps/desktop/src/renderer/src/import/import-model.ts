import { columnTypeProblem, newNameProblem, type AdapterCapabilities, type ColumnKind, type FieldInfo, type ObjectRef } from "@tessera/core";
import type { ImportColumn, ImportPreview, ImportProgress, ImportRequest } from "../../../shared/ipc";

/** Where the wizard puts the rows: into a table that exists, or a new one in a schema or database. */
export type ImportInto = { kind: "existing"; target: ObjectRef } | { kind: "new"; parent: ObjectRef };

export const KINDS: { value: ColumnKind; label: string }[] = [
  { value: "text", label: "Text" },
  { value: "integer", label: "Whole number" },
  { value: "number", label: "Number" },
  { value: "boolean", label: "True/false" },
  { value: "date", label: "Date" },
  { value: "datetime", label: "Date and time" },
];

export const SEPARATORS = [
  { value: ",", label: "Comma (,)" },
  { value: ";", label: "Semicolon (;)" },
  { value: "\t", label: "Tab" },
  { value: "|", label: "Pipe (|)" },
] as const;

/** Whether rows can be imported into `ref`: a table or collection, not a view or a Redis key pattern. */
export function canImportInto(ref: ObjectRef, capabilities: AdapterCapabilities | undefined): boolean {
  if (!capabilities || capabilities.model === "key-value") return false;
  return ref.kind === "table" || ref.kind === "collection";
}

/**
 * Whether a new table can be made in `ref` for an import: a schema, or a
 * database on engines without schemas (MySQL, MongoDB), or the root of
 * engines whose tables are at the top (SQLite, path []).
 */
export function canImportNew(ref: ObjectRef, capabilities: AdapterCapabilities | undefined): boolean {
  if (!capabilities?.tableCreation) return false;
  if (capabilities.model === "document") return ref.kind === "database" && ref.path.length === 1;
  if (capabilities.model !== "relational") return false;
  return ref.kind === "schema" || (ref.kind === "database" && !capabilities.schemas);
}

/** A table name from a file name: its stem, with anything but letters, digits and _ turned into _. */
export function tableNameFor(fileName: string): string {
  const stem = fileName.replace(/\.[^.]*$/, "");
  const name = stem
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  if (!name) return "imported";
  return /^\p{N}/u.test(name) ? `t_${name}` : name;
}

/** One column of the file, and what happens to it. */
export interface ColumnPlan {
  /** Index in the preview's columns. */
  source: number;
  include: boolean;
  /** New table: the column's name. Existing table: the column it goes into, or "" to leave it out. */
  target: string;
  kind: ColumnKind;
  /** New table: the column's type. */
  type: string;
}

/** Columns for a new table: every file column, its type the engine's default for its kind. */
export function planNewTable(preview: ImportPreview, types: Partial<Record<ColumnKind, string>> | undefined): ColumnPlan[] {
  return preview.columns.map((column, source) => ({ source, include: true, target: column.name, kind: column.kind, type: types?.[column.kind] ?? "" }));
}

const TEXT_TYPE = /char|text|string|clob|json|uuid|xml|enum|\bset\b/i;

/**
 * Columns for an existing table: each file column goes into the table's
 * column of the same name (ignoring case, spaces and punctuation), or is
 * left out. Values for text columns go as text, so codes such as "007"
 * keep their zeros.
 */
export function planExisting(preview: ImportPreview, fields: readonly FieldInfo[]): ColumnPlan[] {
  const squash = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const taken = new Set<string>();
  return preview.columns.map((column, source) => {
    const field =
      fields.find((f) => f.name === column.name && !taken.has(f.name)) ??
      fields.find((f) => f.name.toLowerCase() === column.name.toLowerCase() && !taken.has(f.name)) ??
      fields.find((f) => squash(f.name) === squash(column.name) && !taken.has(f.name));
    if (field) taken.add(field.name);
    return { source, include: field !== undefined, target: field?.name ?? "", kind: field ? kindFor(field, column.kind) : column.kind, type: "" };
  });
}

/**
 * How to read a file column going into `field`: as the column's type says
 * (so "abc" can't slip into a number column), keeping true/false for number
 * columns that hold them (MySQL's tinyint(1), Oracle's NUMBER(1)), and as
 * the file suggests when the type says nothing.
 */
export function kindFor(field: FieldInfo, fileKind: ColumnKind): ColumnKind {
  const type = field.type.toLowerCase();
  if (TEXT_TYPE.test(type)) return "text";
  if (/bool|^bit\b/.test(type)) return "boolean";
  if (/timestamp|datetime/.test(type)) return "datetime";
  // Oracle's DATE holds a time too.
  if (/^date\b/.test(type)) return fileKind === "datetime" ? "datetime" : "date";
  const flag = fileKind === "boolean" ? "boolean" : undefined;
  if (/(?:^|[^a-z])(?:tiny|small|medium|big)?int(?:eger|\d)?(?![a-z])|serial|^long\b/.test(type)) return flag ?? "integer";
  if (/real|float|double|numeric|decimal|money|number/.test(type)) return flag ?? "number";
  return fileKind;
}

/** What's wrong with the plan, or undefined when it can be imported. */
export function planProblem(into: ImportInto, tableName: string, plan: readonly ColumnPlan[], needsTypes: boolean): string | undefined {
  const included = plan.filter((c) => c.include && (into.kind === "new" || c.target !== ""));
  if (into.kind === "new") {
    const problem = newNameProblem(tableName, "table");
    if (problem) return problem;
  }
  if (included.length === 0) return "Choose at least one column to import.";
  const seen = new Set<string>();
  for (const column of included) {
    if (into.kind === "new") {
      const problem = newNameProblem(column.target, "column") ?? (needsTypes ? columnTypeProblem(column.type) : undefined);
      if (problem) return problem;
    }
    const folded = column.target.toLowerCase();
    if (seen.has(folded)) return into.kind === "new" ? `Two columns are named "${column.target}".` : `Two columns go into "${column.target}".`;
    seen.add(folded);
  }
  return undefined;
}

/** The request that imports `preview` as `plan` says. */
export function importRequest(requestId: string, connectionId: string, preview: ImportPreview, into: ImportInto, tableName: string, plan: readonly ColumnPlan[], needsTypes: boolean): ImportRequest {
  const columns: ImportColumn[] = plan
    .filter((c) => c.include && c.target !== "")
    .map((c) => ({ source: c.source, target: c.target.trim(), kind: c.kind, ...(into.kind === "new" && needsTypes ? { type: c.type.trim() } : {}) }));
  return {
    requestId,
    connectionId,
    fileId: preview.fileId,
    options: preview.options,
    destination: into.kind === "new" ? { kind: "new", parent: into.parent, name: tableName.trim() } : { kind: "existing", target: into.target },
    columns,
  };
}

/** How far an import is, 0 to 1. */
export function importFraction(progress: Pick<ImportProgress, "bytes" | "totalBytes">): number {
  return progress.totalBytes > 0 ? Math.min(1, progress.bytes / progress.totalBytes) : 0;
}

/** "1,234 rows imported · 42%". */
export function importProgressText(progress: Pick<ImportProgress, "rows" | "bytes" | "totalBytes">): string {
  const rows = `${progress.rows.toLocaleString("en-US")} ${progress.rows === 1 ? "row" : "rows"} imported`;
  return `${rows} · ${Math.floor(importFraction(progress) * 100)}%`;
}

/** What the preview says about how much of the file it read. */
export function sampleText(preview: Pick<ImportPreview, "sampled" | "complete" | "rows">): string {
  const shown = preview.rows.length;
  if (preview.complete) {
    const rows = `${preview.sampled.toLocaleString("en-US")} ${preview.sampled === 1 ? "row" : "rows"}`;
    return shown < preview.sampled ? `The file has ${rows}; the first ${shown} are shown.` : `The file has ${rows}.`;
  }
  return `Showing the first ${shown} rows. Column types were guessed from the first ${preview.sampled.toLocaleString("en-US")}.`;
}

/** The engine's own words for "table". */
export function tableWord(capabilities: AdapterCapabilities | undefined): "table" | "collection" {
  return capabilities?.model === "document" ? "collection" : "table";
}
