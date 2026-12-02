import { TesseraError, type ChangeSet, type DataRecord, type FieldInfo, type Filter, type ReadOptions, type RecordKey } from "@tessera/core";

/** Quotes a name: my]table -> [my]]table]. Never interpolate names any other way. */
export function ident(name: string): string {
  return `[${name.replaceAll("]", "]]")}]`;
}

export function qualified(database: string, schema: string, table: string): string {
  return `${ident(database)}.${ident(schema)}.${ident(table)}`;
}

/** Throws `invalid-input` for a field the table doesn't have. */
export function assertColumns(names: Iterable<string>, columns: ReadonlySet<string>): void {
  for (const name of names) {
    if (!columns.has(name)) throw new TesseraError("invalid-input", `Unknown column "${name}".`);
  }
}

/** Values for one statement, as named parameters @p0, @p1, …. */
export class Params {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `@p${this.values.length - 1}`;
  }
}

function escapeLike(text: string): string {
  return text.replace(/[|%_[]/g, (c) => `|${c}`);
}

function condition(filter: Filter, fields: readonly FieldInfo[], params: Params): string {
  const col = ident(filter.field);
  const value = () => params.add(prepareValue(fields, filter.field, filter.value));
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
      // Case-insensitive whatever the column's collation.
      return `LOWER(CAST(${col} AS nvarchar(max))) LIKE LOWER(${params.add(`%${escapeLike(String(filter.value ?? ""))}%`)}) ESCAPE '|'`;
    case "isNull":
      return `${col} IS NULL`;
    case "notNull":
      return `${col} IS NOT NULL`;
  }
}

export function whereClause(filters: readonly Filter[] | undefined, fields: readonly FieldInfo[], params: Params): string {
  if (!filters?.length) return "";
  return ` WHERE ${filters.map((f) => condition(f, fields, params)).join(" AND ")}`;
}

/** Types SQL Server can't sort by. */
const UNORDERABLE = /^(text|ntext|image|xml|geography|geometry)\b/i;

/**
 * ORDER BY for paging (OFFSET … FETCH needs one): the requested sort, then
 * the key so ties keep a fixed order; without a key, every sortable column.
 */
export function orderClause(sort: ReadOptions["sort"], keyFields: readonly string[], fields: readonly FieldInfo[]): string {
  const parts = (sort ?? []).map((s) => `${ident(s.field)} ${s.direction === "desc" ? "DESC" : "ASC"}`);
  const sorted = new Set((sort ?? []).map((s) => s.field));
  const tiebreak = keyFields.length ? keyFields : sorted.size ? [] : fields.filter((f) => !UNORDERABLE.test(f.type)).map((f) => f.name);
  for (const k of tiebreak) if (!sorted.has(k)) parts.push(`${ident(k)} ASC`);
  return ` ORDER BY ${parts.length ? parts.join(", ") : "(SELECT NULL)"}`;
}

/** `[a] = @p0 AND [b] IS NULL` for a record key. */
export function keyCondition(key: RecordKey, fields: readonly FieldInfo[], params: Params): string {
  const entries = Object.entries(key);
  if (entries.length === 0) throw new TesseraError("invalid-input", "A record key can't be empty.");
  return entries.map(([field, value]) => (value === null ? `${ident(field)} IS NULL` : `${ident(field)} = ${params.add(prepareValue(fields, field, value))}`)).join(" AND ");
}

// --- values going in ---

const BINARY_TYPE = /^(binary|varbinary|image|rowversion|timestamp)\b/i;
const EXACT_DECIMAL = /^(decimal|numeric|money|smallmoney)\b/i;

/**
 * A value as an mssql parameter. Objects and arrays go as JSON text, binary
 * columns accept the "\x0a1b" text the grid shows, and decimals go as text
 * so SQL Server converts them exactly (a JavaScript number would be a float).
 */
export function prepareValue(fields: readonly FieldInfo[], column: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  const type = fields.find((f) => f.name === column)?.type ?? "";
  if (typeof value === "string" && BINARY_TYPE.test(type) && /^\\x(?:[0-9a-f]{2})*$/i.test(value)) return Buffer.from(value.slice(2), "hex");
  if (typeof value === "number" && EXACT_DECIMAL.test(type)) return String(value);
  if (typeof value === "object" && !Buffer.isBuffer(value)) return JSON.stringify(value);
  return value;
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

export function insertStatement(name: string, info: ColumnsInfo, record: DataRecord): { text: string; values: unknown[] } {
  const columns = info.fields.map((f) => f.name).filter((c) => Object.hasOwn(record, c));
  if (columns.length === 0) return { text: `INSERT INTO ${name} DEFAULT VALUES`, values: [] };
  const params = new Params();
  const values = columns.map((c) => params.add(prepareValue(info.fields, c, record[c]))).join(", ");
  return { text: `INSERT INTO ${name} (${columns.map(ident).join(", ")}) VALUES (${values})`, values: params.values };
}

/** One statement per change, in the order they run: deletes, updates, inserts. */
export function changeStatements(name: string, info: ColumnsInfo, changes: ChangeSet): ChangeStatement[] {
  const out: ChangeStatement[] = [];
  (changes.deletes ?? []).forEach((key, index) => {
    assertColumns(Object.keys(key), info.columns);
    const params = new Params();
    const where = keyCondition(key, info.fields, params);
    out.push({ kind: "delete", index, text: `DELETE FROM ${name} WHERE ${where}`, values: params.values, subject: `the row with ${describeKey(key)}` });
  });
  (changes.updates ?? []).forEach(({ key, changes: fields }, index) => {
    assertColumns([...Object.keys(key), ...Object.keys(fields)], info.columns);
    const entries = Object.entries(fields);
    if (entries.length === 0) return;
    const params = new Params();
    const set = entries.map(([field, value]) => `${ident(field)} = ${params.add(prepareValue(info.fields, field, value))}`).join(", ");
    const where = keyCondition(key, info.fields, params);
    out.push({ kind: "update", index, text: `UPDATE ${name} SET ${set} WHERE ${where}`, values: params.values, subject: `the row with ${describeKey(key)}` });
  });
  (changes.inserts ?? []).forEach((record, index) => {
    assertColumns(Object.keys(record), info.columns);
    out.push({ kind: "insert", index, ...insertStatement(name, info, record), subject: `new row ${index + 1}` });
  });
  return out;
}

/** A value as a T-SQL literal, for previews only. */
export function literal(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (Buffer.isBuffer(value)) return `0x${value.toString("hex")}`;
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return `N'${text.replaceAll("'", "''")}'`;
}

/** The statement with `@pN` replaced by literals, skipping text inside quotes and [names]. */
export function inlineSql(text: string, values: readonly unknown[]): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'" || c === "[") {
      const close = text.indexOf(c === "'" ? "'" : "]", i + 1);
      const end = close < 0 ? text.length : close;
      out += text.slice(i, end + 1);
      i = end;
      continue;
    }
    const m = c === "@" ? /^@p(\d+)/.exec(text.slice(i)) : null;
    if (m) {
      out += literal(values[Number(m[1])]);
      i += m[0].length - 1;
      continue;
    }
    out += c;
  }
  return out;
}
