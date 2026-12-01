import { TesseraError, type Filter, type ReadOptions, type RecordKey } from "@tessera/core";

/** Quotes an identifier: `my "table"` -> `"my ""table"""`. Never interpolate names any other way. */
export function ident(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function qualified(schema: string, table: string): string {
  return `${ident(schema)}.${ident(table)}`;
}

/** Collects query parameters and hands out `$n` placeholders. Values never go into SQL text. */
export class Params {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

/** Throws `invalid-input` for a field the table doesn't have. */
export function assertColumns(names: Iterable<string>, columns: ReadonlySet<string>): void {
  for (const name of names) {
    if (!columns.has(name)) throw new TesseraError("invalid-input", `Unknown column "${name}".`);
  }
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function condition(filter: Filter, params: Params): string {
  const col = ident(filter.field);
  const { value } = filter;
  switch (filter.op) {
    case "eq":
      return value === null || value === undefined ? `${col} IS NULL` : `${col} = ${params.add(value)}`;
    case "neq":
      // Rows where the field is null count as "not equal", as in the other adapters.
      return value === null || value === undefined ? `${col} IS NOT NULL` : `${col} IS DISTINCT FROM ${params.add(value)}`;
    case "lt":
      return `${col} < ${params.add(value)}`;
    case "lte":
      return `${col} <= ${params.add(value)}`;
    case "gt":
      return `${col} > ${params.add(value)}`;
    case "gte":
      return `${col} >= ${params.add(value)}`;
    case "contains":
      return `${col}::text ILIKE ${params.add(`%${escapeLike(String(value ?? ""))}%`)} ESCAPE '\\'`;
    case "isNull":
      return `${col} IS NULL`;
    case "notNull":
      return `${col} IS NOT NULL`;
  }
}

export function whereClause(filters: readonly Filter[] | undefined, params: Params): string {
  if (!filters?.length) return "";
  return ` WHERE ${filters.map((f) => condition(f, params)).join(" AND ")}`;
}

/**
 * ORDER BY for paging. Without a requested sort, orders by the primary key
 * (or `fallback`), so offset paging never repeats or skips rows.
 */
export function orderClause(sort: ReadOptions["sort"], keyFields: readonly string[], fallback: string): string {
  const parts = sort?.length
    ? sort.map((s) => `${ident(s.field)} ${s.direction === "desc" ? "DESC" : "ASC"}`)
    : keyFields.length
      ? keyFields.map((k) => `${ident(k)} ASC`)
      : [fallback];
  return ` ORDER BY ${parts.join(", ")}`;
}

/** `"a" = $1 AND "b" IS NULL` for a record key. */
export function keyCondition(key: RecordKey, params: Params): string {
  const entries = Object.entries(key);
  if (entries.length === 0) throw new TesseraError("invalid-input", "A record key can't be empty.");
  return entries.map(([field, value]) => (value === null ? `${ident(field)} IS NULL` : `${ident(field)} = ${params.add(value)}`)).join(" AND ");
}
