import mysql from "mysql2";
import { TesseraError, type ChangeSet, type DataRecord, type FieldInfo, type Filter, type ReadOptions, type RecordKey } from "@tessera/core";

/** Quotes an identifier: my `table` -> `my ``table```. Never interpolate names any other way. */
export function ident(name: string): string {
  return `\`${name.replaceAll("`", "``")}\``;
}

export function qualified(database: string, table: string): string {
  return `${ident(database)}.${ident(table)}`;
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

function condition(filter: Filter, values: unknown[]): string {
  const col = ident(filter.field);
  const { value } = filter;
  const add = (v: unknown) => {
    values.push(v);
    return "?";
  };
  switch (filter.op) {
    case "eq":
      return value === null || value === undefined ? `${col} IS NULL` : `${col} = ${add(value)}`;
    case "neq":
      // Rows where the field is null count as "not equal", as in the other adapters (<=> is null-safe equality).
      return value === null || value === undefined ? `${col} IS NOT NULL` : `NOT (${col} <=> ${add(value)})`;
    case "lt":
      return `${col} < ${add(value)}`;
    case "lte":
      return `${col} <= ${add(value)}`;
    case "gt":
      return `${col} > ${add(value)}`;
    case "gte":
      return `${col} >= ${add(value)}`;
    case "contains":
      // Case-insensitive whatever the column's collation. '|' as the escape works with any sql_mode.
      return `LOWER(CAST(${col} AS CHAR)) LIKE LOWER(${add(`%${escapeLike(String(value ?? ""))}%`)}) ESCAPE '|'`;
    case "isNull":
      return `${col} IS NULL`;
    case "notNull":
      return `${col} IS NOT NULL`;
  }
}

export function whereClause(filters: readonly Filter[] | undefined, values: unknown[]): string {
  if (!filters?.length) return "";
  return ` WHERE ${filters.map((f) => condition(f, values)).join(" AND ")}`;
}

/**
 * ORDER BY for paging. Without a requested sort, orders by the primary key,
 * else by every column, so offset paging never repeats or skips (distinct) rows.
 */
export function orderClause(sort: ReadOptions["sort"], keyFields: readonly string[], allFields: readonly string[]): string {
  const parts = sort?.length
    ? sort.map((s) => `${ident(s.field)} ${s.direction === "desc" ? "DESC" : "ASC"}`)
    : (keyFields.length ? keyFields : allFields).map((k) => `${ident(k)} ASC`);
  return parts.length ? ` ORDER BY ${parts.join(", ")}` : "";
}

/** `` `a` = ? AND `b` IS NULL `` for a record key. */
export function keyCondition(key: RecordKey, values: unknown[]): string {
  const entries = Object.entries(key);
  if (entries.length === 0) throw new TesseraError("invalid-input", "A record key can't be empty.");
  return entries
    .map(([field, value]) => {
      if (value === null) return `${ident(field)} IS NULL`;
      values.push(value);
      return `${ident(field)} = ?`;
    })
    .join(" AND ");
}

// --- values going in ---

const BINARY_TYPE = /binary|blob|^bit/i;
const JSON_TYPE = /^json|longtext/i;

/**
 * A value as mysql2 should send it. mysql2 would expand an object into
 * `key = value` pairs, so objects and arrays go as JSON text; binary columns
 * accept the "\x0a1b" text the grid shows.
 */
export function prepareValue(fields: readonly FieldInfo[], column: string, value: unknown): unknown {
  if (value === null || value === undefined) return value ?? null;
  const type = fields.find((f) => f.name === column)?.type ?? "";
  if (typeof value === "string" && BINARY_TYPE.test(type) && /^\\x(?:[0-9a-f]{2})*$/i.test(value)) return Buffer.from(value.slice(2), "hex");
  if (typeof value === "object") return JSON.stringify(value);
  if (typeof value === "boolean" && !JSON_TYPE.test(type)) return value ? 1 : 0;
  return value;
}

function prepared(fields: readonly FieldInfo[], record: DataRecord): DataRecord {
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, prepareValue(fields, k, v)]));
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
  values: unknown[];
  /** For messages: `the row with id = 5`, `new row 2`. */
  subject: string;
}

export function describeKey(key: RecordKey): string {
  return Object.entries(key)
    .map(([k, v]) => `${k} = ${v === null ? "NULL" : typeof v === "string" ? `'${v}'` : JSON.stringify(v)}`)
    .join(", ");
}

/** One statement per change, in the order they run: deletes, updates, inserts. */
export function changeStatements(database: string, table: string, info: ColumnsInfo, changes: ChangeSet): ChangeStatement[] {
  const name = qualified(database, table);
  const out: ChangeStatement[] = [];

  (changes.deletes ?? []).forEach((key, index) => {
    assertColumns(Object.keys(key), info.columns);
    const values: unknown[] = [];
    const where = keyCondition(prepared(info.fields, key), values);
    out.push({ kind: "delete", index, text: `DELETE FROM ${name} WHERE ${where}`, values, subject: `the row with ${describeKey(key)}` });
  });

  (changes.updates ?? []).forEach(({ key, changes: fields }, index) => {
    assertColumns([...Object.keys(key), ...Object.keys(fields)], info.columns);
    const entries = Object.entries(fields);
    if (entries.length === 0) return;
    const values: unknown[] = [];
    const set = entries
      .map(([field, value]) => {
        values.push(prepareValue(info.fields, field, value));
        return `${ident(field)} = ?`;
      })
      .join(", ");
    const where = keyCondition(prepared(info.fields, key), values);
    out.push({ kind: "update", index, text: `UPDATE ${name} SET ${set} WHERE ${where}`, values, subject: `the row with ${describeKey(key)}` });
  });

  (changes.inserts ?? []).forEach((record, index) => {
    assertColumns(Object.keys(record), info.columns);
    const columns = info.fields.map((f) => f.name).filter((c) => Object.hasOwn(record, c));
    const subject = `new row ${index + 1}`;
    if (columns.length === 0) {
      out.push({ kind: "insert", index, text: `INSERT INTO ${name} () VALUES ()`, values: [], subject });
      return;
    }
    const values = columns.map((c) => prepareValue(info.fields, c, record[c]));
    out.push({
      kind: "insert",
      index,
      text: `INSERT INTO ${name} (${columns.map(ident).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      values,
      subject,
    });
  });

  return out;
}

/** The statement with its values inlined, for previews (mysql2's own escaping). */
export function inlineSql(text: string, values: readonly unknown[]): string {
  return mysql.format(text, values as Parameters<typeof mysql.format>[1]);
}
