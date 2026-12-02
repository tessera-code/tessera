import type { ChangeSet, DataRecord, FieldInfo, RecordKey } from "@tessera/core";
import type { ChangeFailure } from "../../../shared/ipc";

/**
 * Staged edits to one table: nothing reaches the database until the user
 * reviews and applies them. Existing rows are identified by their primary key
 * (taken from the row as loaded), so edits survive reloads, sorting and
 * filtering.
 */

export interface StagedUpdate {
  key: RecordKey;
  /** The row as it was loaded, to show what changed and to drop no-op edits. */
  original: DataRecord;
  changes: DataRecord;
}

export interface StagedInsert {
  id: number;
  /** Columns left out get the column's default. */
  values: DataRecord;
}

export interface Edits {
  updates: Record<string, StagedUpdate>;
  deletes: Record<string, RecordKey>;
  inserts: StagedInsert[];
  nextInsertId: number;
}

export const noEdits: Edits = { updates: {}, deletes: {}, inserts: [], nextInsertId: 1 };

export function keyOf(row: DataRecord, keyFields: readonly string[]): RecordKey {
  return Object.fromEntries(keyFields.map((k) => [k, row[k] ?? null]));
}

export const keyId = (key: RecordKey): string => JSON.stringify(Object.entries(key));

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Changes one cell of a loaded row. Setting it back to the loaded value un-stages it. */
export function setCell(edits: Edits, row: DataRecord, keyFields: readonly string[], column: string, value: unknown): Edits {
  const key = keyOf(row, keyFields);
  const id = keyId(key);
  if (edits.deletes[id]) return edits;
  const existing = edits.updates[id] ?? { key, original: row, changes: {} };
  const changes = { ...existing.changes };
  if (same(existing.original[column], value)) delete changes[column];
  else changes[column] = value;
  const updates = { ...edits.updates };
  if (Object.keys(changes).length === 0) delete updates[id];
  else updates[id] = { ...existing, changes };
  return { ...edits, updates };
}

/** A loaded row's value with staged edits applied, and whether it is staged. */
export function cellValue(edits: Edits, row: DataRecord, keyFields: readonly string[], column: string): { value: unknown; changed: boolean } {
  if (keyFields.length === 0) return { value: row[column], changed: false };
  const update = edits.updates[keyId(keyOf(row, keyFields))];
  if (update && Object.hasOwn(update.changes, column)) return { value: update.changes[column], changed: true };
  return { value: row[column], changed: false };
}

export const isDeleted = (edits: Edits, row: DataRecord, keyFields: readonly string[]): boolean =>
  keyFields.length > 0 && Boolean(edits.deletes[keyId(keyOf(row, keyFields))]);

/**
 * Marks rows for deletion, or restores them when every one is already
 * marked. A row's staged updates are dropped when it is deleted.
 */
export function toggleDeletes(edits: Edits, rows: DataRecord[], keyFields: readonly string[]): Edits {
  const keys = rows.map((r) => keyOf(r, keyFields));
  const allDeleted = keys.every((k) => edits.deletes[keyId(k)]);
  const deletes = { ...edits.deletes };
  const updates = { ...edits.updates };
  for (const key of keys) {
    const id = keyId(key);
    if (allDeleted) delete deletes[id];
    else {
      deletes[id] = key;
      delete updates[id];
    }
  }
  return { ...edits, deletes, updates };
}

export function addInsert(edits: Edits, values: DataRecord = {}): Edits {
  return { ...edits, inserts: [...edits.inserts, { id: edits.nextInsertId, values }], nextInsertId: edits.nextInsertId + 1 };
}

/** Sets a new row's cell; `undefined` goes back to the column default. */
export function setInsertCell(edits: Edits, id: number, column: string, value: unknown): Edits {
  return {
    ...edits,
    inserts: edits.inserts.map((ins) => {
      if (ins.id !== id) return ins;
      const values = { ...ins.values };
      if (value === undefined) delete values[column];
      else values[column] = value;
      return { ...ins, values };
    }),
  };
}

export function removeInserts(edits: Edits, ids: ReadonlySet<number>): Edits {
  return { ...edits, inserts: edits.inserts.filter((i) => !ids.has(i.id)) };
}

export function changeCount(edits: Edits): number {
  return Object.keys(edits.updates).length + Object.keys(edits.deletes).length + edits.inserts.length;
}

/** The staged edits as a ChangeSet. Its order matches `afterApply`. */
export function toChangeSet(edits: Edits): ChangeSet {
  const set: ChangeSet = {};
  const deletes = Object.values(edits.deletes);
  const updates = Object.values(edits.updates).map(({ key, changes }) => ({ key, changes }));
  if (deletes.length) set.deletes = deletes;
  if (updates.length) set.updates = updates;
  if (edits.inserts.length) set.inserts = edits.inserts.map((i) => i.values);
  return set;
}

/** After a partial apply (no transactions), keeps only the edits that failed. */
export function afterApply(edits: Edits, failures: ChangeFailure[]): Edits {
  const failed = (kind: ChangeFailure["kind"]) => new Set(failures.filter((f) => f.kind === kind).map((f) => f.index));
  const [d, u, i] = [failed("delete"), failed("update"), failed("insert")];
  return {
    updates: Object.fromEntries(Object.entries(edits.updates).filter((_, n) => u.has(n))),
    deletes: Object.fromEntries(Object.entries(edits.deletes).filter((_, n) => d.has(n))),
    inserts: edits.inserts.filter((_, n) => i.has(n)),
    nextInsertId: edits.nextInsertId,
  };
}

/** A copy of `row` as a new row: key columns are left to their defaults. */
export function duplicateValues(row: DataRecord, keyFields: readonly string[]): DataRecord {
  return Object.fromEntries(Object.entries(row).filter(([k]) => !keyFields.includes(k)));
}

// --- turning typed text into values ---

const NUMERIC = /^(?:numeric|decimal|money|bigint|smallint|mediumint|tinyint|integer|int\d?|real|double|float\d?|number|long|serial|bigserial)\b/i;
const BOOLEAN = /^bool/i;
const JSON_TYPE = /^jsonb?$|^json\b|^object|^array/i;
const TEXT = /char|text|string|citext|name|uuid/i;

/** The text the editor starts with for a value. */
export function editText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/**
 * What the user typed, as a value for the column. Empty input means NULL for
 * non-text columns. Exact numbers that a double can't hold stay text; the
 * database converts them.
 */
export function parseEditValue(text: string, field?: Pick<FieldInfo, "type">): { value: unknown } | { error: string } {
  const type = field?.type ?? "";
  const trimmed = text.trim();
  if (trimmed === "" && type && !TEXT.test(type)) return { value: null };
  if (BOOLEAN.test(type)) {
    if (/^(true|t|yes|1)$/i.test(trimmed)) return { value: true };
    if (/^(false|f|no|0)$/i.test(trimmed)) return { value: false };
    return { error: "Enter true or false." };
  }
  if (NUMERIC.test(type)) {
    // MySQL's BOOLEAN is TINYINT(1): accept true/false too.
    if (/^tinyint\(1\)/i.test(type) && /^(true|false)$/i.test(trimmed)) return { value: /^true$/i.test(trimmed) ? 1 : 0 };
    if (!/^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(trimmed)) return { error: "Enter a number." };
    const n = Number(trimmed);
    return { value: Number.isSafeInteger(n) || (!Number.isInteger(n) && String(n) === trimmed) ? n : trimmed };
  }
  if (JSON_TYPE.test(type)) {
    try {
      return { value: JSON.parse(text) as unknown };
    } catch {
      return { error: "That isn't valid JSON." };
    }
  }
  return { value: text };
}

// --- describing changes, for engines that can't preview statements ---

function show(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "string") return `'${value}'`;
  return JSON.stringify(value);
}

const describeKey = (key: RecordKey): string =>
  Object.entries(key)
    .map(([k, v]) => `${k} = ${show(v)}`)
    .join(", ");

const describeValues = (values: DataRecord): string =>
  Object.entries(values)
    .map(([k, v]) => `${k} = ${show(v)}`)
    .join(", ");

/** One line per change, in the order they are applied. */
export function describeChanges(edits: Edits): string[] {
  return [
    ...Object.values(edits.deletes).map((key) => `Delete the row with ${describeKey(key)}`),
    ...Object.values(edits.updates).map(({ key, changes }) => `Update the row with ${describeKey(key)}: set ${describeValues(changes)}`),
    ...edits.inserts.map(({ values }) =>
      Object.keys(values).length ? `Insert a row: ${describeValues(values)}` : "Insert a row with default values",
    ),
  ];
}
