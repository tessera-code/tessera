import type { BindParameters } from "oracledb";
import { TesseraError, type ChangeSet, type DataRecord, type FieldInfo, type Filter, type ReadOptions, type RecordKey } from "@tessera/core";
import { UNORDERABLE } from "./values.js";

/** Quotes a name: my table -> "my table". Oracle names can't hold a double quote. Never interpolate names any other way. */
export function ident(name: string): string {
  if (name.includes('"') || name.includes("\0")) throw new TesseraError("invalid-input", `Oracle names can't contain double quotes: ${name}`);
  return `"${name}"`;
}

export function qualified(schema: string, table: string): string {
  return `${ident(schema)}.${ident(table)}`;
}

/** What statements need to know about a table. */
export interface ColumnsInfo {
  fields: FieldInfo[];
  columns: ReadonlySet<string>;
  /** For tables without a primary key: the field that holds each row's ROWID, which is then the key. */
  rowid?: string;
}

/** A field as SQL: its quoted name, or the ROWID pseudo-column for the rowid field. */
export function column(name: string, info: Pick<ColumnsInfo, "rowid">): string {
  return name === info.rowid ? "ROWID" : ident(name);
}

/** Throws `invalid-input` for a field the table doesn't have. */
export function assertColumns(names: Iterable<string>, columns: ReadonlySet<string>): void {
  for (const name of names) {
    if (!columns.has(name)) throw new TesseraError("invalid-input", `Unknown column "${name}".`);
  }
}

/** Values for one statement, as named binds :p0, :p1, …. */
export class Params {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `:p${this.values.length - 1}`;
  }
  /** The binds as oracledb takes them: { p0: …, p1: … }. */
  get binds(): BindParameters {
    return binds(this.values);
  }
}

export function binds(values: readonly unknown[]): BindParameters {
  return Object.fromEntries(values.map((v, i) => [`p${i}`, v])) as BindParameters;
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function condition(filter: Filter, info: ColumnsInfo, params: Params): string {
  const col = column(filter.field, info);
  const value = () => params.add(prepareValue(info.fields, filter.field, filter.value));
  switch (filter.op) {
    case "eq":
      return filter.value === null || filter.value === undefined ? `${col} IS NULL` : `${col} = ${value()}`;
    case "neq":
      // Rows where the field is null count as "not equal", as in the other adapters.
      return filter.value === null || filter.value === undefined ? `${col} IS NOT NULL` : `(${col} <> ${value()} OR ${col} IS NULL)`;
    case "lt":
      return `${col} < ${value()}`;
    case "lte":
      return `${col} <= ${value()}`;
    case "gt":
      return `${col} > ${value()}`;
    case "gte":
      return `${col} >= ${value()}`;
    case "contains":
      // Case-insensitive; numbers and dates are compared as the text Tessera shows.
      return `LOWER(${col}) LIKE LOWER(${params.add(`%${escapeLike(String(filter.value ?? ""))}%`)}) ESCAPE '\\'`;
    case "isNull":
      return `${col} IS NULL`;
    case "notNull":
      return `${col} IS NOT NULL`;
  }
}

export function whereClause(filters: readonly Filter[] | undefined, info: ColumnsInfo, params: Params): string {
  if (!filters?.length) return "";
  return ` WHERE ${filters.map((f) => condition(f, info, params)).join(" AND ")}`;
}

/**
 * ORDER BY for paging: the requested sort, then the key (or ROWID) so ties
 * keep a fixed order; without either, every sortable column.
 */
export function orderClause(sort: ReadOptions["sort"], keyFields: readonly string[], info: ColumnsInfo): string {
  const parts = (sort ?? []).map((s) => `${column(s.field, info)} ${s.direction === "desc" ? "DESC" : "ASC"}`);
  const sorted = new Set((sort ?? []).map((s) => s.field));
  const tiebreak = keyFields.length ? keyFields : sorted.size ? [] : info.fields.filter((f) => !UNORDERABLE.test(f.type)).map((f) => f.name);
  for (const k of tiebreak) if (!sorted.has(k)) parts.push(`${column(k, info)} ASC`);
  return parts.length ? ` ORDER BY ${parts.join(", ")}` : "";
}

/** `"a" = :p0 AND "b" IS NULL` for a record key. */
export function keyCondition(key: RecordKey, info: ColumnsInfo, params: Params): string {
  const entries = Object.entries(key);
  if (entries.length === 0) throw new TesseraError("invalid-input", "A record key can't be empty.");
  return entries
    .map(([field, value]) => (value === null ? `${column(field, info)} IS NULL` : `${column(field, info)} = ${params.add(prepareValue(info.fields, field, value))}`))
    .join(" AND ");
}

// --- values going in ---

const BINARY_TYPE = /^(RAW|LONG RAW|BLOB)\b/i;

/**
 * A value as an oracledb bind. Text goes as text, so Oracle converts it to
 * the column's type (dates use the session's ISO formats, see index.ts).
 * Binary columns accept the "\x0a1b" text the grid shows; true and false
 * become 1 and 0 except in BOOLEAN columns; objects and arrays go as JSON.
 */
export function prepareValue(fields: readonly FieldInfo[], name: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  const type = fields.find((f) => f.name === name)?.type ?? "";
  if (typeof value === "string" && BINARY_TYPE.test(type) && /^\\x(?:[0-9a-f]{2})*$/i.test(value)) return Buffer.from(value.slice(2), "hex");
  if (typeof value === "boolean" && type !== "BOOLEAN") return value ? 1 : 0;
  if (typeof value === "object" && !Buffer.isBuffer(value)) return JSON.stringify(value);
  return value;
}

// --- staged edits ---

export interface ChangeStatement {
  kind: "delete" | "update" | "insert";
  index: number;
  text: string;
  values: unknown[];
  /** For messages: `the row with id = 5`, `new row 2`. */
  subject: string;
}

export function describeKey(key: RecordKey): string {
  return Object.entries(key)
    .map(([k, v]) => `${k} = ${v === null ? "NULL" : typeof v === "string" ? `'${v}'` : JSON.stringify(v)}`)
    .join(", ");
}

/** Fields that can be set: not the rowid. */
function settable(info: ColumnsInfo, record: DataRecord): string[] {
  return info.fields.map((f) => f.name).filter((c) => c !== info.rowid && Object.hasOwn(record, c));
}

export function insertStatement(name: string, info: ColumnsInfo, record: DataRecord): { text: string; values: unknown[] } {
  const columns = settable(info, record);
  if (columns.length === 0) {
    // Oracle has no DEFAULT VALUES; setting the first column to its default does the same.
    const first = info.fields.find((f) => f.name !== info.rowid);
    if (!first) throw new TesseraError("invalid-input", "This table has no columns to insert into.");
    return { text: `INSERT INTO ${name} (${ident(first.name)}) VALUES (DEFAULT)`, values: [] };
  }
  const params = new Params();
  const values = columns.map((c) => params.add(prepareValue(info.fields, c, record[c]))).join(", ");
  return { text: `INSERT INTO ${name} (${columns.map(ident).join(", ")}) VALUES (${values})`, values: params.values };
}

export function updateStatement(name: string, info: ColumnsInfo, key: RecordKey, changes: DataRecord): { text: string; values: unknown[] } | undefined {
  const entries = Object.entries(changes).filter(([field]) => field !== info.rowid);
  if (entries.length === 0) return undefined;
  const params = new Params();
  const set = entries.map(([field, value]) => `${ident(field)} = ${params.add(prepareValue(info.fields, field, value))}`).join(", ");
  const where = keyCondition(key, info, params);
  return { text: `UPDATE ${name} SET ${set} WHERE ${where}`, values: params.values };
}

/** One statement per change, in the order they run: deletes, updates, inserts. */
export function changeStatements(name: string, info: ColumnsInfo, changes: ChangeSet): ChangeStatement[] {
  const out: ChangeStatement[] = [];
  (changes.deletes ?? []).forEach((key, index) => {
    assertColumns(Object.keys(key), info.columns);
    const params = new Params();
    const where = keyCondition(key, info, params);
    out.push({ kind: "delete", index, text: `DELETE FROM ${name} WHERE ${where}`, values: params.values, subject: `the row with ${describeKey(key)}` });
  });
  (changes.updates ?? []).forEach(({ key, changes: fields }, index) => {
    assertColumns([...Object.keys(key), ...Object.keys(fields)], info.columns);
    const statement = updateStatement(name, info, key, fields);
    if (statement) out.push({ kind: "update", index, ...statement, subject: `the row with ${describeKey(key)}` });
  });
  (changes.inserts ?? []).forEach((record, index) => {
    assertColumns(Object.keys(record), info.columns);
    out.push({ kind: "insert", index, ...insertStatement(name, info, record), subject: `new row ${index + 1}` });
  });
  return out;
}

/** A value as an Oracle literal, for previews only. */
export function literal(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (Buffer.isBuffer(value)) return `HEXTORAW('${value.toString("hex").toUpperCase()}')`;
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return `'${text.replaceAll("'", "''")}'`;
}

/** The statement with `:pN` replaced by literals, skipping text inside quotes. */
export function inlineSql(text: string, values: readonly unknown[]): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'" || c === '"') {
      const close = text.indexOf(c, i + 1);
      const end = close < 0 ? text.length : close;
      out += text.slice(i, end + 1);
      i = end;
      continue;
    }
    const m = c === ":" ? /^:p(\d+)/.exec(text.slice(i)) : null;
    if (m) {
      out += literal(values[Number(m[1])]);
      i += m[0].length - 1;
      continue;
    }
    out += c;
  }
  return out;
}
