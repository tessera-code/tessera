import { TesseraError, type DataRecord, type Filter, type ObjectRef } from "@tessera/core";

/**
 * How keys appear in the grid. A key group (`user:*`) is a table with one row
 * per key: `key` (the name without the group's prefix), `type`, `ttl`
 * (seconds, or null) and either `value` or, for hashes, one column per field.
 */

/** Columns every row has. A hash field with one of these names, or starting with "@", gets an "@" in front. */
export const META = ["key", "type", "ttl", "value"] as const;
const META_SET = new Set<string>(META);

export const fieldToColumn = (field: string): string => (META_SET.has(field) || field.startsWith("@") ? `@${field}` : field);
export const columnToField = (column: string): string => (column.startsWith("@") ? column.slice(1) : column);
export const isMeta = (column: string): boolean => META_SET.has(column);

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Text, or `\x…` hex for bytes that aren't valid UTF-8 (then `binary` is true). */
export function decode(value: Buffer | string | null | undefined): { text: string; binary: boolean } {
  if (value === null || value === undefined) return { text: "", binary: false };
  if (typeof value === "string") return { text: value, binary: false };
  try {
    return { text: utf8.decode(value), binary: false };
  } catch {
    return { text: `\\x${value.toString("hex")}`, binary: true };
  }
}

/**
 * Redis stores text; the grid shows text that is exactly a number's own
 * spelling ("42", "-1.5") as that number, so it sorts, filters and lines up
 * as one. "007", "1e3" and integers beyond 2^53 stay text, so nothing changes
 * when a value is written back.
 */
export function gridValue(text: string): string | number {
  if (!/^-?(0|[1-9]\d*)(\.\d+)?$/.test(text)) return text;
  const n = Number(text);
  return Number.isFinite(n) && String(n) === text && (Number.isSafeInteger(n) || !Number.isInteger(n)) ? n : text;
}

/** A grid value as Redis stores it. */
export function toStored(value: unknown, column: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value === null || value === undefined) throw new TesseraError("invalid-input", `"${column}" can't be empty.`);
  return JSON.stringify(value);
}

// --- targets ---

export interface Group {
  /** The numbered database. */
  db: number;
  /** The fixed start of the group's keys ("user:"); "" for every key. */
  prefix: string;
}

/** The database number of a "db3" path segment. */
export function databaseOf(segment: string | undefined): number | undefined {
  const m = /^db(\d+)$/.exec(segment ?? "");
  return m ? Number(m[1]) : undefined;
}

/** A key group's database and prefix. Groups are `<prefix>*`, so a path without the "*" names nothing here. */
export function groupOf(target: ObjectRef): Group {
  const [dbName, pattern, ...rest] = target.path;
  const db = databaseOf(dbName);
  if (db === undefined || pattern === undefined || rest.length > 0 || !pattern.endsWith("*")) {
    throw new TesseraError("not-found", `There's no key group "${target.path.join(" › ")}".`);
  }
  return { db, prefix: pattern.slice(0, -1) };
}

/** A glob for SCAN MATCH that matches `text` literally. */
export const escapeGlob = (text: string): string => text.replace(/[*?[\]\\]/g, "\\$&");

/** A glob matching text that contains `text`, ignoring case: "Ab" → "*[aA][bB]*". */
export function containsGlob(text: string): string {
  let out = "";
  for (const c of text) {
    const lower = c.toLowerCase();
    const upper = c.toUpperCase();
    out += lower !== upper && lower.length === 1 && upper.length === 1 ? `[${lower}${upper}]` : escapeGlob(c);
  }
  return `*${out}*`;
}

/** The grid's key for a full key name: without the group's prefix, a number when it spells one. */
export const rowKey = (name: string, prefix: string): string | number => gridValue(name.slice(prefix.length));

/** The full key name for a grid key. */
export function keyName(value: unknown, prefix: string): string {
  if (value === null || value === undefined || value === "") throw new TesseraError("invalid-input", "A key needs a name.");
  return prefix + toStored(value, "key");
}

// --- filters and sorting ---

/**
 * Orders grid values: absent and null first, then numbers, then text (by
 * code point, so it's the same everywhere), then anything else as JSON.
 */
export function compareValues(a: unknown, b: unknown): number {
  const rank = (v: unknown) => (v === null || v === undefined ? 0 : typeof v === "number" ? 1 : typeof v === "string" ? 2 : 3);
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 1) return (a as number) - (b as number);
  const sa = ra === 2 ? (a as string) : JSON.stringify(a ?? null);
  const sb = rb === 2 ? (b as string) : JSON.stringify(b ?? null);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** Whether `value` passes `filter`. A filter value that spells a number compares as one. */
export function matches(value: unknown, filter: Filter): boolean {
  const missing = value === null || value === undefined;
  if (filter.op === "isNull") return missing;
  if (filter.op === "notNull") return !missing;
  const wanted = typeof filter.value === "string" ? gridValue(filter.value) : filter.value;
  if (filter.op === "contains") {
    if (missing) return false;
    const hay = typeof value === "string" ? value : typeof value === "number" ? String(value) : JSON.stringify(value);
    return hay.toLowerCase().includes(String(filter.value ?? "").toLowerCase());
  }
  if (filter.op === "neq") return missing || compareValues(value, wanted) !== 0;
  if (missing) return false;
  const c = compareValues(value, wanted);
  switch (filter.op) {
    case "eq":
      return c === 0;
    case "lt":
      return c < 0;
    case "lte":
      return c <= 0;
    case "gt":
      return c > 0;
    case "gte":
      return c >= 0;
    default:
      return false;
  }
}

export function passes(record: DataRecord, filters: readonly Filter[]): boolean {
  return filters.every((f) => matches(record[f.field], f));
}
