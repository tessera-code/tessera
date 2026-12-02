import { TesseraError, type ChangeSet, type DataRecord, type FieldInfo, type Filter, type ReadOptions, type RecordKey } from "@tessera/core";
import type { SqlValue } from "./protocol.js";

/** Quotes an identifier: my "table" -> "my ""table""". Never interpolate names any other way. */
export function ident(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Throws `invalid-input` for a field the table doesn't have. */
export function assertColumns(names: Iterable<string>, columns: ReadonlySet<string>): void {
  for (const name of names) {
    if (!columns.has(name)) throw new TesseraError("invalid-input", `Unknown column "${name}".`);
  }
}

function escapeLike(text: string): string {
  return text.replace(/[|%_]/g, (c) => `|${c}`);
}

function condition(filter: Filter, fields: readonly FieldInfo[], values: SqlValue[]): string {
  const col = ident(filter.field);
  const { value } = filter;
  const add = (v: unknown) => {
    values.push(prepareValue(fields, filter.field, v));
    return "?";
  };
  switch (filter.op) {
    case "eq":
      return value === null || value === undefined ? `${col} IS NULL` : `${col} = ${add(value)}`;
    case "neq":
      // IS NOT is SQLite's null-safe "not equal": rows where the field is null count as not equal.
      return value === null || value === undefined ? `${col} IS NOT NULL` : `${col} IS NOT ${add(value)}`;
    case "lt":
      return `${col} < ${add(value)}`;
    case "lte":
      return `${col} <= ${add(value)}`;
    case "gt":
      return `${col} > ${add(value)}`;
    case "gte":
      return `${col} >= ${add(value)}`;
    case "contains":
      values.push(`%${escapeLike(String(value ?? ""))}%`);
      return `LOWER(CAST(${col} AS TEXT)) LIKE LOWER(?) ESCAPE '|'`;
    case "isNull":
      return `${col} IS NULL`;
    case "notNull":
      return `${col} IS NOT NULL`;
  }
}

export function whereClause(filters: readonly Filter[] | undefined, fields: readonly FieldInfo[], values: SqlValue[]): string {
  if (!filters?.length) return "";
  return ` WHERE ${filters.map((f) => condition(f, fields, values)).join(" AND ")}`;
}

/**
 * ORDER BY for paging: the requested sort, then the key so rows that tie
 * keep a fixed order. Without a key (views), every column is used, so
 * offset paging never repeats or skips (distinct) rows.
 */
export function orderClause(sort: ReadOptions["sort"], keyFields: readonly string[], allFields: readonly string[]): string {
  const parts = (sort ?? []).map((s) => `${ident(s.field)} ${s.direction === "desc" ? "DESC" : "ASC"}`);
  const sorted = new Set((sort ?? []).map((s) => s.field));
  for (const k of keyFields.length ? keyFields : sorted.size ? [] : allFields) {
    if (!sorted.has(k)) parts.push(`${ident(k)} ASC`);
  }
  return parts.length ? ` ORDER BY ${parts.join(", ")}` : "";
}

/** `"a" = ? AND "b" IS NULL` for a record key. */
export function keyCondition(key: RecordKey, fields: readonly FieldInfo[], values: SqlValue[]): string {
  const entries = Object.entries(key);
  if (entries.length === 0) throw new TesseraError("invalid-input", "A record key can't be empty.");
  return entries
    .map(([field, value]) => {
      if (value === null) return `${ident(field)} IS NULL`;
      values.push(prepareValue(fields, field, value));
      return `${ident(field)} = ?`;
    })
    .join(" AND ");
}

// --- values going in ---

const BINARY_TYPE = /blob|binary/i;
const REAL_TYPE = /real|floa|doub/i;

/**
 * A value as node:sqlite should bind it. Objects and arrays go as JSON text,
 * booleans as 1/0, and binary columns accept the "\x0a1b" text the grid
 * shows. Whole numbers go as integers (node:sqlite would send every number
 * as a float, which columns without a type keep as 5.0).
 */
export function prepareValue(fields: readonly FieldInfo[], column: string, value: unknown): SqlValue {
  if (value === null || value === undefined) return null;
  const type = fields.find((f) => f.name === column)?.type ?? "";
  if (typeof value === "string" && BINARY_TYPE.test(type) && /^\\x(?:[0-9a-f]{2})*$/i.test(value)) return Buffer.from(value.slice(2), "hex");
  if (typeof value === "boolean") return value ? 1n : 0n;
  if (typeof value === "number") return Number.isSafeInteger(value) && !REAL_TYPE.test(type) ? BigInt(value) : value;
  if (typeof value === "string" || typeof value === "bigint" || value instanceof Uint8Array) return value;
  return JSON.stringify(value);
}

// --- staged edits ---

export interface ColumnsInfo {
  fields: FieldInfo[];
  columns: ReadonlySet<string>;
}

export interface ChangeStatement {
  kind: "delete" | "update" | "insert";
  index: number;
  text: string;
  values: SqlValue[];
  /** For messages: `the row with id = 5`, `new row 2`. */
  subject: string;
}

export function describeKey(key: RecordKey): string {
  return Object.entries(key)
    .map(([k, v]) => `${k} = ${v === null ? "NULL" : typeof v === "string" ? `'${v}'` : JSON.stringify(v)}`)
    .join(", ");
}

/** The INSERT for one record; a record with no values gets every column's default. */
export function insertStatement(table: string, info: ColumnsInfo, record: DataRecord): { text: string; values: SqlValue[] } {
  const columns = info.fields.map((f) => f.name).filter((c) => Object.hasOwn(record, c));
  if (columns.length === 0) return { text: `INSERT INTO ${ident(table)} DEFAULT VALUES`, values: [] };
  return {
    text: `INSERT INTO ${ident(table)} (${columns.map(ident).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    values: columns.map((c) => prepareValue(info.fields, c, record[c])),
  };
}

/** One statement per change, in the order they run: deletes, updates, inserts. */
export function changeStatements(table: string, info: ColumnsInfo, changes: ChangeSet): ChangeStatement[] {
  const name = ident(table);
  const out: ChangeStatement[] = [];

  (changes.deletes ?? []).forEach((key, index) => {
    assertColumns(Object.keys(key), info.columns);
    const values: SqlValue[] = [];
    const where = keyCondition(key, info.fields, values);
    out.push({ kind: "delete", index, text: `DELETE FROM ${name} WHERE ${where}`, values, subject: `the row with ${describeKey(key)}` });
  });

  (changes.updates ?? []).forEach(({ key, changes: fields }, index) => {
    assertColumns([...Object.keys(key), ...Object.keys(fields)], info.columns);
    const entries = Object.entries(fields);
    if (entries.length === 0) return;
    const values: SqlValue[] = [];
    const set = entries
      .map(([field, value]) => {
        values.push(prepareValue(info.fields, field, value));
        return `${ident(field)} = ?`;
      })
      .join(", ");
    const where = keyCondition(key, info.fields, values);
    out.push({ kind: "update", index, text: `UPDATE ${name} SET ${set} WHERE ${where}`, values, subject: `the row with ${describeKey(key)}` });
  });

  (changes.inserts ?? []).forEach((record, index) => {
    assertColumns(Object.keys(record), info.columns);
    out.push({ kind: "insert", index, ...insertStatement(table, info, record), subject: `new row ${index + 1}` });
  });

  return out;
}

/** A value as a SQLite literal, for previews only. */
export function literal(value: SqlValue): string {
  if (value === null) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString("hex")}'`;
  return `'${value.replaceAll("'", "''")}'`;
}

/** The statement with its `?` placeholders replaced by literals, skipping quoted text and names. */
export function inlineSql(text: string, values: readonly SqlValue[]): string {
  let out = "";
  let next = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'" || c === '"') {
      const end = text.indexOf(c, i + 1);
      const close = end < 0 ? text.length : end;
      out += text.slice(i, close + 1);
      i = close;
    } else if (c === "?" && next < values.length) {
      out += literal(values[next++]!);
    } else {
      out += c;
    }
  }
  return out;
}
