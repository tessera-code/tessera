import type { FieldInfo, Filter, ReadOptions } from "@tessera/core";

/** Sorting and filtering for the grid. Both run on the server through `read`. */

export type Sort = NonNullable<ReadOptions["sort"]>;

/**
 * Clicking a header cycles ascending → descending → off. With `multi`
 * (Shift-click) the column is added to the existing sort instead of
 * replacing it.
 */
export function nextSort(sort: Sort, field: string, multi: boolean): Sort {
  const current = sort.find((s) => s.field === field);
  const next = !current ? "asc" : current.direction === "asc" ? "desc" : null;
  if (!multi) return next ? [{ field, direction: next }] : [];
  if (!current) return [...sort, { field, direction: "asc" }];
  return next ? sort.map((s) => (s.field === field ? { field, direction: next } : s)) : sort.filter((s) => s.field !== field);
}

export const FILTER_OPS: { op: Filter["op"]; label: string; needsValue: boolean }[] = [
  { op: "eq", label: "=", needsValue: true },
  { op: "neq", label: "≠", needsValue: true },
  { op: "lt", label: "<", needsValue: true },
  { op: "lte", label: "≤", needsValue: true },
  { op: "gt", label: ">", needsValue: true },
  { op: "gte", label: "≥", needsValue: true },
  { op: "contains", label: "contains", needsValue: true },
  { op: "isNull", label: "is NULL", needsValue: false },
  { op: "notNull", label: "is not NULL", needsValue: false },
];

export const opLabel = (op: Filter["op"]): string => FILTER_OPS.find((o) => o.op === op)?.label ?? op;

const NUMERIC = /^(?:numeric|decimal|money|bigint|smallint|mediumint|tinyint|integer|int\d?|real|double|float\d?|number|long|serial|bigserial)\b/i;
const BOOLEAN = /^bool/i;

/**
 * Turns what the user typed into a filter value for the field's type.
 * Numbers that a double can't hold exactly (big integers, exact decimals)
 * stay strings; the server converts them. `contains` always takes text.
 */
export function parseFilterValue(text: string, op: Filter["op"], field?: Pick<FieldInfo, "type">): { value?: unknown; error?: string } {
  const spec = FILTER_OPS.find((o) => o.op === op);
  if (!spec?.needsValue) return {};
  if (op === "contains") return { value: text };
  const type = field?.type ?? "";
  const trimmed = text.trim();
  if (BOOLEAN.test(type)) {
    if (/^(true|t|yes|1)$/i.test(trimmed)) return { value: true };
    if (/^(false|f|no|0)$/i.test(trimmed)) return { value: false };
    return { error: "Enter true or false." };
  }
  if (NUMERIC.test(type)) {
    if (!/^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(trimmed)) return { error: "Enter a number." };
    const n = Number(trimmed);
    return { value: Number.isSafeInteger(n) || (!Number.isInteger(n) && String(n) === trimmed) ? n : trimmed };
  }
  return { value: text };
}

/** A filter as a chip label, e.g. `name contains "ann"`. */
export function describeFilter(f: Filter): string {
  const spec = FILTER_OPS.find((o) => o.op === f.op);
  if (!spec?.needsValue) return `${f.field} ${opLabel(f.op)}`;
  const value = typeof f.value === "string" ? `"${f.value}"` : String(f.value);
  return `${f.field} ${opLabel(f.op)} ${value}`;
}

/** The filter that keeps only rows whose `field` equals `value` (used by "Filter by this value"). */
export function filterForValue(field: string, value: unknown): Filter {
  if (value === null || value === undefined) return { field, op: "isNull" };
  if (typeof value === "object") return { field, op: "eq", value: JSON.stringify(value) };
  return { field, op: "eq", value };
}

const NUMBER_TEXT = /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** Orders two cell values: NULLs last, numbers (and numeric text) by value, everything else as text. */
export function compareValues(a: unknown, b: unknown): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull || bNull) return aNull === bNull ? 0 : aNull ? 1 : -1;
  const an = typeof a === "number" ? a : typeof a === "string" && NUMBER_TEXT.test(a) ? Number(a) : NaN;
  const bn = typeof b === "number" ? b : typeof b === "string" && NUMBER_TEXT.test(b) ? Number(b) : NaN;
  if (!Number.isNaN(an) && !Number.isNaN(bn)) return an - bn;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  const at = typeof a === "object" ? JSON.stringify(a) : String(a);
  const bt = typeof b === "object" ? JSON.stringify(b) : String(b);
  return at.localeCompare(bt, undefined, { numeric: true });
}

/** Sorts loaded rows in memory (for query results; tables sort on the server). Stable; NULLs stay last either way. */
export function sortRows<R extends Record<string, unknown>>(rows: R[], sort: Sort): R[] {
  if (sort.length === 0) return rows;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((x, y) => {
      for (const { field, direction } of sort) {
        const a = x.row[field];
        const b = y.row[field];
        const nulls = (a === null || a === undefined) !== (b === null || b === undefined);
        const c = compareValues(a, b);
        if (c !== 0) return nulls || direction === "asc" ? c : -c;
      }
      return x.index - y.index;
    })
    .map(({ row }) => row);
}
