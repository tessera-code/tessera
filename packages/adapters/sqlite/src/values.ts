import type { ColumnMeta, SqlValue } from "./protocol.js";

/**
 * A SQLite value as plain JSON-compatible data: integers too large for a
 * JavaScript number become text (so none lose precision) and blobs become
 * "\x0a1b" hex text, as in the other adapters.
 */
export function toJsonSafe(value: SqlValue): unknown {
  if (typeof value === "bigint") return value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER ? Number(value) : value.toString();
  if (value instanceof Uint8Array) return `\\x${Buffer.from(value).toString("hex")}`;
  return value;
}

/** A column's declared type as the app shows it; columns declared without one take any value. */
export function declaredType(type: string | null | undefined): string {
  return type?.trim() ? type.trim().toLowerCase() : "any";
}

/**
 * The type of a query result column: its declared type when it comes from a
 * table column, else what its values are (SQLite types each value, not each
 * expression), so numbers still line up as numbers.
 */
export function resultType(column: ColumnMeta, rows: readonly SqlValue[][], index: number): string {
  if (column.type) return declaredType(column.type);
  let seen: string | undefined;
  for (const row of rows) {
    const v = row[index];
    if (v === null || v === undefined) continue;
    const t = typeof v === "bigint" ? "integer" : typeof v === "number" ? "real" : typeof v === "string" ? "text" : "blob";
    if (seen === undefined || seen === t) seen = t;
    else if ((seen === "integer" && t === "real") || (seen === "real" && t === "integer")) seen = "real";
    else return "any";
  }
  return seen ?? "any";
}
