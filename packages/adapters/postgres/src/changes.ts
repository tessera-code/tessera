import type { ChangeSet, DataRecord, FieldInfo, RecordKey } from "@tessera/core";
import { assertColumns, ident, keyCondition, Params, qualified } from "./sql.js";

/** What the statements need to know about the table. */
export interface ColumnsInfo {
  fields: FieldInfo[];
  columns: ReadonlySet<string>;
}

export interface ChangeStatement {
  kind: "delete" | "update" | "insert";
  /** Position of the change within its kind in the ChangeSet. */
  index: number;
  text: string;
  values: unknown[];
  /** For messages: `the row with id = 5`, `new row 2`. */
  subject: string;
}

const JSON_TYPE = /^jsonb?$/;

/**
 * node-postgres sends JS arrays as Postgres arrays, which a json/jsonb column
 * rejects; send JSON text instead. Other values go through unchanged.
 */
export function prepareValue(fields: FieldInfo[], column: string, value: unknown): unknown {
  const type = fields.find((f) => f.name === column)?.type;
  if (type && JSON_TYPE.test(type) && value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

function prepared(fields: FieldInfo[], record: DataRecord): DataRecord {
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, prepareValue(fields, k, v)]));
}

export function describeKey(key: RecordKey): string {
  return Object.entries(key)
    .map(([k, v]) => `${k} = ${v === null ? "NULL" : typeof v === "string" ? `'${v}'` : JSON.stringify(v)}`)
    .join(", ");
}

/**
 * One statement per change, in the order `applyChanges` runs them: deletes,
 * then updates, then inserts (so a deleted key can be inserted again).
 */
export function changeStatements(schema: string, table: string, info: ColumnsInfo, changes: ChangeSet): ChangeStatement[] {
  const name = qualified(schema, table);
  const out: ChangeStatement[] = [];

  (changes.deletes ?? []).forEach((key, index) => {
    assertColumns(Object.keys(key), info.columns);
    const params = new Params();
    const where = keyCondition(prepared(info.fields, key), params);
    out.push({ kind: "delete", index, text: `DELETE FROM ${name} WHERE ${where}`, values: params.values, subject: `the row with ${describeKey(key)}` });
  });

  (changes.updates ?? []).forEach(({ key, changes: fields }, index) => {
    assertColumns([...Object.keys(key), ...Object.keys(fields)], info.columns);
    const entries = Object.entries(fields);
    if (entries.length === 0) return;
    const params = new Params();
    const set = entries.map(([field, value]) => `${ident(field)} = ${params.add(prepareValue(info.fields, field, value))}`).join(", ");
    const where = keyCondition(prepared(info.fields, key), params);
    out.push({ kind: "update", index, text: `UPDATE ${name} SET ${set} WHERE ${where}`, values: params.values, subject: `the row with ${describeKey(key)}` });
  });

  (changes.inserts ?? []).forEach((record, index) => {
    assertColumns(Object.keys(record), info.columns);
    const columns = info.fields.map((f) => f.name).filter((c) => Object.hasOwn(record, c));
    const subject = `new row ${index + 1}`;
    if (columns.length === 0) {
      out.push({ kind: "insert", index, text: `INSERT INTO ${name} DEFAULT VALUES`, values: [], subject });
      return;
    }
    const params = new Params();
    const values = columns.map((c) => params.add(prepareValue(info.fields, c, record[c]))).join(", ");
    out.push({ kind: "insert", index, text: `INSERT INTO ${name} (${columns.map(ident).join(", ")}) VALUES (${values})`, values: params.values, subject });
  });

  return out;
}

/** A value as an SQL literal, for previews only. */
export function literal(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return `'${text.replaceAll("'", "''")}'`;
}

/**
 * Puts the values into the statement text for reading: `$1` becomes its
 * literal. Placeholders inside quoted names (`"a$1"`) are left alone.
 */
export function inlineSql(text: string, values: readonly unknown[]): string {
  let out = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') quoted = !quoted;
    if (!quoted && c === "$") {
      const digits = /^\d+/.exec(text.slice(i + 1))?.[0];
      if (digits) {
        out += literal(values[Number(digits) - 1]);
        i += digits.length;
        continue;
      }
    }
    out += c;
  }
  return out;
}
