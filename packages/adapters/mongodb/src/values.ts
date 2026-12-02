import { Binary, BSON, Decimal128, Double, Int32, Long, ObjectId, UUID, type Document } from "mongodb";
import { TesseraError, type DataRecord, type FieldInfo } from "@tessera/core";

const { EJSON } = BSON;

/**
 * Documents as plain JSON-compatible records, and back.
 *
 * A document's own fields work like SQL columns: ObjectIds, dates, decimals
 * and longs too big for a JavaScript number become text, and the field's type
 * (inferred from a sample, see `inferFields`) says how to turn edited text
 * back into BSON. Values nested inside objects and arrays use Extended JSON
 * (`{ "$oid": "…" }`, `{ "$date": "…" }`), so editing them as JSON keeps
 * their types.
 */

type BsonValue = { _bsontype: string };
const bsonTypeOf = (v: unknown): string | undefined =>
  typeof v === "object" && v !== null && "_bsontype" in v ? String((v as BsonValue)._bsontype) : undefined;

/** The type name the app shows for one value, as MongoDB names types ($type). */
export function bsonType(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "double";
  if (typeof value === "bigint") return "long";
  if (value instanceof Date) return "date";
  if (Array.isArray(value)) return "array";
  if (value instanceof RegExp) return "regex";
  switch (bsonTypeOf(value)) {
    case "ObjectId":
      return "objectId";
    case "Int32":
      return "int";
    case "Double":
      return "double";
    case "Long":
      return "long";
    case "Decimal128":
      return "decimal";
    case "Binary":
      return (value as Binary).sub_type === Binary.SUBTYPE_UUID ? "uuid" : "binary";
    case "Timestamp":
      return "timestamp";
    case "BSONRegExp":
      return "regex";
    case "MinKey":
      return "minKey";
    case "MaxKey":
      return "maxKey";
    case "Code":
      return "javascript";
    case "DBRef":
      return "dbPointer";
    case "BSONSymbol":
      return "symbol";
  }
  return "object";
}

const numberText = (n: number): number | string => (Number.isFinite(n) ? n : String(n));

function longValue(v: Long): number | string {
  const n = v.toNumber();
  return Number.isSafeInteger(n) ? n : v.toString();
}

/** A document field's value as the grid shows it (see the module comment). */
export function toCell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return numberText(value);
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  switch (bsonTypeOf(value)) {
    case "ObjectId":
      return (value as ObjectId).toHexString();
    case "Int32":
      return (value as Int32).value;
    case "Double":
      return numberText((value as Double).value);
    case "Long":
      return longValue(value as Long);
    case "Decimal128":
      return (value as Decimal128).toString();
    case "Binary": {
      const b = value as Binary;
      return b.sub_type === Binary.SUBTYPE_UUID && b.position === 16 ? b.toUUID().toHexString(true) : `\\x${Buffer.from(b.buffer.subarray(0, b.position)).toString("hex")}`;
    }
  }
  return toNested(value);
}

/** A value inside an object or array, as relaxed Extended JSON that keeps every type. */
export function toNested(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : { $numberDouble: String(value) };
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : { $numberLong: value.toString() };
  if (value instanceof Date) return { $date: Number.isNaN(value.getTime()) ? null : value.toISOString() };
  if (Array.isArray(value)) return value.map(toNested);
  switch (bsonTypeOf(value)) {
    case "ObjectId":
      return { $oid: (value as ObjectId).toHexString() };
    case "Int32":
      return (value as Int32).value;
    case "Double":
      return toNested((value as Double).value);
    case "Long": {
      const v = longValue(value as Long);
      return typeof v === "number" ? v : { $numberLong: v };
    }
    case "Decimal128":
      return { $numberDecimal: (value as Decimal128).toString() };
    case undefined: {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as object)) Object.defineProperty(out, k, { value: toNested(v), enumerable: true, writable: true, configurable: true });
      return out;
    }
  }
  // Binary, Timestamp, regexes and the rarer types: canonical Extended JSON.
  return EJSON.serialize(value, { relaxed: false });
}

export function toRecord(doc: Document): DataRecord {
  const out: DataRecord = {};
  for (const [k, v] of Object.entries(doc)) Object.defineProperty(out, k, { value: toCell(v), enumerable: true, writable: true, configurable: true });
  return out;
}

const NUMERIC = ["int", "long", "double", "decimal"];

/** One type for a field whose values have several: the widest number, else "mixed". */
function mergeTypes(types: Set<string>): string {
  if (types.size === 0) return "null";
  if (types.size === 1) return [...types][0]!;
  if ([...types].every((t) => NUMERIC.includes(t))) return [...NUMERIC].reverse().find((t) => types.has(t))!;
  return "mixed";
}

/**
 * Fields seen in `docs`, `_id` first, then in the order they first appear.
 * A field is nullable when some document lacks it or holds null.
 */
export function inferFields(docs: readonly Document[]): FieldInfo[] {
  const seen = new Map<string, { types: Set<string>; count: number; nulls: number }>();
  for (const doc of docs) {
    for (const [k, v] of Object.entries(doc)) {
      let entry = seen.get(k);
      if (!entry) seen.set(k, (entry = { types: new Set(), count: 0, nulls: 0 }));
      entry.count++;
      const t = bsonType(v);
      if (t === "null") entry.nulls++;
      else entry.types.add(t);
    }
  }
  const names = [...seen.keys()].sort((a, b) => Number(b === "_id") - Number(a === "_id"));
  return names.map((name) => {
    const e = seen.get(name)!;
    return { name, type: mergeTypes(e.types), nullable: name !== "_id" && (e.count < docs.length || e.nulls > 0), isPrimaryKey: name === "_id" };
  });
}

// --- values going in ---

const HEX24 = /^[0-9a-f]{24}$/i;

function invalid(field: string, what: string): never {
  throw new TesseraError("invalid-input", `"${field}" needs ${what}.`);
}

/**
 * A grid value as BSON for a field of type `type` (see `bsonType`): text
 * becomes an ObjectId, date, decimal, long or UUID where the field holds
 * those, whole numbers stay doubles in double fields, and objects and arrays
 * are read as Extended JSON.
 */
export function fromCell(field: string, type: string | undefined, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return EJSON.deserialize(value as Document, { relaxed: true });
  switch (type) {
    case "objectId":
      if (typeof value === "string" && HEX24.test(value)) return new ObjectId(value);
      return invalid(field, "an ObjectId: 24 hexadecimal characters");
    case "date": {
      const d = new Date(typeof value === "number" ? value : String(value));
      if (Number.isNaN(d.getTime())) invalid(field, "a date, e.g. 2026-12-01T10:15:00Z");
      return d;
    }
    case "decimal":
      try {
        return Decimal128.fromString(String(value).trim());
      } catch {
        return invalid(field, "a decimal number");
      }
    case "long":
      if (!/^-?\d+$/.test(String(value).trim())) invalid(field, "a whole number");
      return Long.fromString(String(value).trim());
    case "int":
      if (typeof value === "number" && Number.isInteger(value) && Math.abs(value) < 2 ** 31) return new Int32(value);
      if (typeof value === "string" && /^-?\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value))) return Number(value);
      return value;
    case "double":
      if (typeof value === "number") return new Double(value);
      if (typeof value === "string" && /^(-?Infinity|NaN|-?[\d.]+(e[+-]?\d+)?)$/i.test(value.trim())) return new Double(Number(value));
      return value;
    case "uuid":
      try {
        return new UUID(String(value));
      } catch {
        return invalid(field, "a UUID");
      }
    case "binary":
      if (typeof value === "string" && /^\\x(?:[0-9a-f]{2})*$/i.test(value)) return new Binary(Buffer.from(value.slice(2), "hex"));
      return invalid(field, 'binary data as hex, e.g. "\\x0aff"');
    case "bool":
      if (typeof value === "string" && /^(true|false)$/i.test(value.trim())) return /^true$/i.test(value.trim());
      return value;
  }
  return value;
}

/** A record key value as a filter: a 24-character hex `_id` of unknown type matches the ObjectId or the text. */
export function keyMatch(field: string, type: string | undefined, value: unknown): unknown {
  if (typeof value === "string" && HEX24.test(value) && type !== "objectId" && type !== "string") {
    return { $in: [value, new ObjectId(value)] };
  }
  return literalValue(field, type, value);
}

/** Field names starting with $ are query operators, never data: refused in filters, sorts, keys and edits. */
export function assertFieldName(name: string): void {
  if (name.startsWith("$") || name === "") throw new TesseraError("invalid-input", `"${name}" isn't a field name.`);
}

/**
 * A value to match in a filter or key: like `fromCell`, but an object that
 * holds query operators (`{ $ne: 1 }`) is refused, so a value can never
 * change what the query does.
 */
export function literalValue(field: string, type: string | undefined, value: unknown): unknown {
  const out = fromCell(field, type, value);
  if (typeof out === "object" && out !== null && !("_bsontype" in out) && !(out instanceof Date) && !Array.isArray(out)) {
    if (Object.keys(out).some((k) => k.startsWith("$"))) throw new TesseraError("invalid-input", `The value for "${field}" can't contain query operators.`);
  }
  return out;
}

/** For `$regex`-free contains filters: text with regex characters escaped. */
export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

