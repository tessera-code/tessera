import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { TesseraError, type DataRecord, type FieldInfo, type Filter, type ReadOptions } from "@tessera/core";

export type Item = Record<string, AttributeValue>;

/** Type names the grid shows, one per DynamoDB attribute type. */
const TYPE_NAMES = {
  S: "string",
  N: "number",
  B: "binary",
  BOOL: "boolean",
  NULL: "null",
  M: "map",
  L: "list",
  SS: "string set",
  NS: "number set",
  BS: "binary set",
} as const;
type TypeKey = keyof typeof TYPE_NAMES;
export type TypeName = (typeof TYPE_NAMES)[TypeKey] | "mixed";

/** The key attribute types a table definition allows. */
export type KeyType = "S" | "N" | "B";

export function typeOf(value: AttributeValue): TypeName {
  for (const key of Object.keys(TYPE_NAMES) as TypeKey[]) {
    if ((value as unknown as Record<string, unknown>)[key] !== undefined) return TYPE_NAMES[key];
  }
  return "mixed";
}

export function keyTypeName(type: KeyType): TypeName {
  return TYPE_NAMES[type];
}

/**
 * A DynamoDB number (always sent as text) as JSON: a number when a double
 * holds it exactly enough (whole numbers up to 2^53, up to 15 significant
 * digits otherwise), else the text, so no digits are lost.
 */
export function numberFrom(text: string): number | string {
  const n = Number(text);
  if (!Number.isFinite(n)) return text;
  if (/^[+-]?\d+$/.test(text)) return Number.isSafeInteger(n) ? n : text;
  const digits = text.replace(/[eE].*$/, "").replace(/[^\d]/g, "").replace(/^0+/, "").replace(/0+$/, "");
  return digits.length <= 15 ? n : text;
}

const hex = (bytes: Uint8Array) => `0x${Buffer.from(bytes).toString("hex")}`;

/**
 * An attribute as JSON-compatible data: numbers as `numberFrom` says,
 * binary as 0x… hex, sets as arrays, maps and lists converted throughout.
 */
export function toJson(value: AttributeValue): unknown {
  if (value.S !== undefined) return value.S;
  if (value.N !== undefined) return numberFrom(value.N);
  if (value.BOOL !== undefined) return value.BOOL;
  if (value.NULL !== undefined) return null;
  if (value.B !== undefined) return hex(value.B);
  if (value.M !== undefined) return Object.fromEntries(Object.entries(value.M).map(([k, v]) => [k, toJson(v)]));
  if (value.L !== undefined) return value.L.map(toJson);
  if (value.SS !== undefined) return [...value.SS];
  if (value.NS !== undefined) return value.NS.map(numberFrom);
  if (value.BS !== undefined) return value.BS.map(hex);
  return null;
}

/** An item as a record with every one of `fields`: attributes it lacks are null. */
export function toRecord(item: Item, fields: readonly FieldInfo[]): DataRecord {
  const record: DataRecord = {};
  for (const { name } of fields) record[name] = item[name] === undefined ? null : toJson(item[name]);
  return record;
}

/**
 * The fields of some items: `known` first (the key and a table's sampled
 * shape), then attributes they don't name, by name. A field's type is its
 * attributes' type, or "mixed"; it is nullable when an item lacks it or holds NULL.
 */
export function inferFields(items: readonly Item[], known: readonly FieldInfo[] = []): FieldInfo[] {
  const seen = new Map<string, { types: Set<TypeName>; count: number; nulls: number }>();
  for (const item of items) {
    for (const [name, value] of Object.entries(item)) {
      const entry = seen.get(name) ?? { types: new Set(), count: 0, nulls: 0 };
      const type = typeOf(value);
      if (type === "null") entry.nulls++;
      else entry.types.add(type);
      entry.count++;
      seen.set(name, entry);
    }
  }
  const fields = known.map((f) => ({ ...f }));
  const names = new Set(fields.map((f) => f.name));
  for (const name of [...seen.keys()].filter((n) => !names.has(n)).sort()) {
    const e = seen.get(name)!;
    const type: TypeName = e.types.size === 1 ? [...e.types][0]! : e.types.size === 0 ? "null" : "mixed";
    fields.push({ name, type, nullable: e.count < items.length || e.nulls > 0, isPrimaryKey: false });
  }
  return fields;
}

// --- Grid values to attributes ---

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const HEX = /^(0x)?([0-9a-f]{2})*$/i;

/**
 * A grid value (JSON data as `toJson` gives it, or text the user typed) as
 * an attribute. `type` is the field's type, when known, so "42" typed into
 * a number field is stored as a number; without it the value's own JSON
 * type decides. Throws `invalid-input` naming the field when it doesn't fit.
 */
export function toAttribute(value: unknown, type: TypeName | undefined, field: string): AttributeValue {
  const bad = (expected: string): never => {
    throw new TesseraError("invalid-input", `"${field}" needs ${expected}, not ${JSON.stringify(value)}.`);
  };
  if (value === null || value === undefined) return { NULL: true };
  switch (type) {
    case "string":
      if (typeof value === "string") return { S: value };
      if (typeof value === "number" || typeof value === "boolean") return { S: String(value) };
      return bad("text");
    case "number":
      return { N: numberText(value) ?? bad("a number") };
    case "boolean":
      if (typeof value === "boolean") return { BOOL: value };
      if (typeof value === "string" && /^(true|false)$/i.test(value.trim())) return { BOOL: value.trim().toLowerCase() === "true" };
      return bad("true or false");
    case "binary":
      return { B: bytes(value) ?? bad("bytes written as hex, such as 0x0a1b") };
    case "string set":
    case "number set":
    case "binary set": {
      const items = structured(value, "array") as unknown[] | undefined;
      if (!items || items.length === 0) return bad("a non-empty list, written as a JSON array (DynamoDB has no empty sets)");
      if (new Set(items.map((i) => JSON.stringify(i))).size !== items.length) return bad("a list without repeats");
      if (type === "string set") return { SS: items.map((i) => (typeof i === "string" ? i : bad("a list of text"))) };
      if (type === "number set") return { NS: items.map((i) => numberText(i) ?? bad("a list of numbers")) };
      return { BS: items.map((i) => bytes(i) ?? bad("a list of hex bytes")) };
    }
    case "map": {
      const map = structured(value, "object");
      if (!map) return bad("a map, written as a JSON object");
      return { M: Object.fromEntries(Object.entries(map).map(([k, v]) => [k, toAttribute(v, undefined, `${field}.${k}`)])) };
    }
    case "list": {
      const list = structured(value, "array") as unknown[] | undefined;
      if (!list) return bad("a list, written as a JSON array");
      return { L: list.map((v, i) => toAttribute(v, undefined, `${field}[${i}]`)) };
    }
  }
  if (typeof value === "string") return { S: value };
  if (typeof value === "number") return Number.isFinite(value) ? { N: String(value) } : bad("a finite number");
  if (typeof value === "bigint") return { N: value.toString() };
  if (typeof value === "boolean") return { BOOL: value };
  if (Array.isArray(value)) return { L: value.map((v, i) => toAttribute(v, undefined, `${field}[${i}]`)) };
  if (typeof value === "object") return { M: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toAttribute(v, undefined, `${field}.${k}`)])) };
  return bad("a value DynamoDB can store");
}

/** A key attribute, which must have its table-defined type. */
export function toKeyAttribute(value: unknown, type: KeyType, field: string): AttributeValue {
  if (value === null || value === undefined) throw new TesseraError("invalid-input", `A key needs a value for "${field}".`);
  return toAttribute(value, keyTypeName(type), field);
}

function numberText(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string" && NUMBER.test(value.trim())) return value.trim();
  return undefined;
}

function bytes(value: unknown): Uint8Array | undefined {
  if (typeof value !== "string" || !HEX.test(value.trim())) return undefined;
  return new Uint8Array(Buffer.from(value.trim().replace(/^0x/i, ""), "hex"));
}

/** An array or object, or text holding one as JSON, or undefined. */
function structured(value: unknown, want: "array" | "object"): Record<string, unknown> | unknown[] | undefined {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (want === "array") return Array.isArray(parsed) ? parsed : undefined;
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
}

// --- Filtering and sorting in Tessera, for reads DynamoDB can't do itself ---

const INTEGER = /^[+-]?\d+$/;

/** Orders converted values: nulls last, numbers numerically, everything else as text. */
export function compareValues(a: unknown, b: unknown): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull || bNull) return aNull === bNull ? 0 : aNull ? 1 : -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  const x = typeof a === "string" ? a : JSON.stringify(a);
  const y = typeof b === "string" ? b : JSON.stringify(b);
  // Numbers too precise for a double come back as text; compare whole ones as numbers.
  if (INTEGER.test(x) && INTEGER.test(y) && (typeof a === "number" || typeof b === "number" || (x.length > 15 && y.length > 15))) {
    const d = BigInt(x) - BigInt(y);
    return d === 0n ? 0 : d < 0n ? -1 : 1;
  }
  return x < y ? -1 : x > y ? 1 : 0;
}

/** A filter's value in the form a converted value of this field has, so they compare. */
function filterTarget(target: unknown, sample: unknown): unknown {
  if (typeof sample === "number" && typeof target === "string" && NUMBER.test(target.trim())) return Number(target);
  if (typeof sample === "boolean" && typeof target === "string") return target.trim().toLowerCase() === "true";
  if (typeof sample === "string" && (typeof target === "number" || typeof target === "boolean")) return String(target);
  return target;
}

/** Whether a converted record passes a filter, with the meaning the grid gives every engine. */
export function passes(record: DataRecord, filter: Filter): boolean {
  const value = record[filter.field];
  const isNull = value === null || value === undefined;
  if (filter.op === "isNull") return isNull;
  if (filter.op === "notNull") return !isNull;
  if (filter.op === "contains") {
    if (isNull) return false;
    const hay = typeof value === "string" ? value : JSON.stringify(value);
    return hay.toLowerCase().includes(String(filter.value ?? "").toLowerCase());
  }
  if (isNull) return false;
  const target = filterTarget(filter.value, value);
  if (target === null || target === undefined) return false;
  const order = compareValues(value, target);
  switch (filter.op) {
    case "eq":
      return order === 0;
    case "neq":
      return order !== 0;
    case "lt":
      return order < 0;
    case "lte":
      return order <= 0;
    case "gt":
      return order > 0;
    case "gte":
      return order >= 0;
  }
  return false;
}

export function compareRecords(a: DataRecord, b: DataRecord, sort: NonNullable<ReadOptions["sort"]>): number {
  for (const { field, direction } of sort) {
    const order = compareValues(a[field], b[field]);
    if (order !== 0) return direction === "asc" ? order : -order;
  }
  return 0;
}

// --- Page positions ---

/** An item key as cursor text (binary as base64, so it survives JSON). */
export function encodeKey(key: Item): string {
  const plain = Object.fromEntries(
    Object.entries(key).map(([k, v]) => [k, v.B !== undefined ? { B64: Buffer.from(v.B).toString("base64") } : v]),
  );
  return Buffer.from(JSON.stringify(plain)).toString("base64url");
}

export function decodeKey(text: string): Item | undefined {
  try {
    const plain = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Record<string, Record<string, unknown>>;
    if (plain === null || typeof plain !== "object" || Array.isArray(plain)) return undefined;
    const key: Item = {};
    for (const [k, v] of Object.entries(plain)) {
      if (typeof v?.["S"] === "string") key[k] = { S: v["S"] };
      else if (typeof v?.["N"] === "string") key[k] = { N: v["N"] };
      else if (typeof v?.["B64"] === "string") key[k] = { B: new Uint8Array(Buffer.from(v["B64"], "base64")) };
      else return undefined;
    }
    return key;
  } catch {
    return undefined;
  }
}
