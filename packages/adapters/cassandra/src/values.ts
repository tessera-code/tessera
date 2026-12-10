import cassandra from "cassandra-driver";
import { TesseraError, type DataRecord, type Filter, type ReadOptions } from "@tessera/core";

const { types } = cassandra;
const { dataTypes } = types;

/** A column type as the driver describes it in result metadata. */
export interface ColumnType {
  code: number;
  info?: unknown;
}

const SIMPLE_NAMES: Record<number, string> = {
  [dataTypes.ascii]: "ascii",
  [dataTypes.bigint]: "bigint",
  [dataTypes.blob]: "blob",
  [dataTypes.boolean]: "boolean",
  [dataTypes.counter]: "counter",
  [dataTypes.decimal]: "decimal",
  [dataTypes.double]: "double",
  [dataTypes.float]: "float",
  [dataTypes.int]: "int",
  [dataTypes.text]: "text",
  [dataTypes.timestamp]: "timestamp",
  [dataTypes.uuid]: "uuid",
  [dataTypes.varchar]: "text",
  [dataTypes.varint]: "varint",
  [dataTypes.timeuuid]: "timeuuid",
  [dataTypes.inet]: "inet",
  [dataTypes.date]: "date",
  [dataTypes.time]: "time",
  [dataTypes.smallint]: "smallint",
  [dataTypes.tinyint]: "tinyint",
  [dataTypes.duration]: "duration",
};

/** The CQL name of a result column's type, e.g. "map<text, int>". */
export function typeName(type: ColumnType): string {
  const simple = SIMPLE_NAMES[type.code];
  if (simple) return simple;
  switch (type.code) {
    case dataTypes.list:
    case dataTypes.set:
      return `${type.code === dataTypes.list ? "list" : "set"}<${typeName(type.info as ColumnType)}>`;
    case dataTypes.map: {
      const [k, v] = type.info as [ColumnType, ColumnType];
      return `map<${typeName(k)}, ${typeName(v)}>`;
    }
    case dataTypes.tuple:
      return `tuple<${(type.info as ColumnType[]).map(typeName).join(", ")}>`;
    case dataTypes.udt:
      return (type.info as { name?: string } | undefined)?.name ?? "udt";
    case dataTypes.custom: {
      const info = String(type.info ?? "custom");
      return info.startsWith("org.apache.cassandra.db.marshal.VectorType") ? "vector" : info.replace(/^org\.apache\.cassandra\.db\.marshal\./, "");
    }
  }
  return "unknown";
}

/**
 * A value the driver returned, as JSON-compatible data: bigint and varint
 * as numbers when they fit in a double (else strings), decimals as strings
 * (they'd lose digits as numbers), timestamps as ISO 8601 in UTC, blobs as
 * 0x… hex (CQL's own blob notation), dates, times, UUIDs, addresses and
 * durations as their CQL text. Collections, tuples and UDTs become arrays
 * and objects of converted values.
 */
export function toJsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (value instanceof types.Long || value instanceof types.Integer) {
    const text = value.toString();
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : text;
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Buffer.isBuffer(value)) return `0x${value.toString("hex")}`;
  if (value instanceof types.Tuple) return value.values().map(toJsonSafe);
  if (
    value instanceof types.BigDecimal ||
    value instanceof types.LocalDate ||
    value instanceof types.LocalTime ||
    value instanceof types.Uuid ||
    value instanceof types.InetAddress ||
    value instanceof types.Duration
  ) {
    return value.toString();
  }
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (ArrayBuffer.isView(value)) return Array.from(value as unknown as ArrayLike<number>, (n) => toJsonSafe(n));
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(toJsonSafe(k)), toJsonSafe(v)]));
  if (value instanceof Set) return [...value].map(toJsonSafe);
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJsonSafe(v)]));
  return String(value);
}

/** A row as JSON-compatible data. */
export function toRecord(row: Record<string, unknown>, columns: readonly string[]): DataRecord {
  const record: DataRecord = {};
  for (const name of columns) record[name] = toJsonSafe(row[name]);
  return record;
}

const INTEGER = /^[+-]?\d+$/;
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
/** "2024-02-29 13:45:06", with optional fraction and zone: no zone means UTC. */
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)\s*(Z|[+-]\d{2}:?\d{2})?)?$/i;
const INT_RANGES: Record<number, [number, number]> = {
  [dataTypes.int]: [-(2 ** 31), 2 ** 31 - 1],
  [dataTypes.smallint]: [-(2 ** 15), 2 ** 15 - 1],
  [dataTypes.tinyint]: [-128, 127],
};

/**
 * A value from the grid (JSON data, as `toJsonSafe` gives it, or text the
 * user typed) as the driver must send it for a column of `type`. Throws
 * `invalid-input` naming the column when it doesn't fit.
 */
export function prepareValue(value: unknown, type: ColumnType, column: string): unknown {
  if (value === null || value === undefined) return null;
  const bad = (expected: string): never => {
    throw new TesseraError("invalid-input", `"${column}" needs ${expected}, not ${JSON.stringify(value)}.`);
  };
  const text = typeof value === "string" ? value.trim() : undefined;
  try {
    switch (type.code) {
      case dataTypes.ascii:
      case dataTypes.text:
      case dataTypes.varchar:
        if (typeof value === "string") return value;
        if (typeof value === "number" || typeof value === "boolean") return String(value);
        return bad("text");
      case dataTypes.int:
      case dataTypes.smallint:
      case dataTypes.tinyint: {
        const n = typeof value === "number" ? value : text !== undefined && INTEGER.test(text) ? Number(text) : NaN;
        const [min, max] = INT_RANGES[type.code]!;
        if (!Number.isInteger(n) || n < min || n > max) return bad(`a whole number from ${min} to ${max}`);
        return n;
      }
      case dataTypes.bigint:
      case dataTypes.counter:
        if (typeof value === "number" && Number.isSafeInteger(value)) return types.Long.fromNumber(value);
        if (text !== undefined && INTEGER.test(text)) {
          const long = types.Long.fromString(text.replace(/^\+/, ""));
          if (long.toString() !== BigInt(text).toString()) return bad("a whole number that fits in 64 bits");
          return long;
        }
        return bad("a whole number");
      case dataTypes.varint:
        if (typeof value === "number" && Number.isSafeInteger(value)) return types.Integer.fromNumber(value);
        if (text !== undefined && INTEGER.test(text)) return types.Integer.fromString(text.replace(/^\+/, ""));
        return bad("a whole number");
      case dataTypes.float:
      case dataTypes.double:
        if (typeof value === "number") return value;
        if (text !== undefined && NUMBER.test(text)) return Number(text);
        if (text !== undefined && /^[+-]?(Infinity|NaN)$/.test(text)) return Number(text);
        return bad("a number");
      case dataTypes.decimal:
        if (typeof value === "number" && Number.isFinite(value)) return types.BigDecimal.fromString(String(value));
        if (text !== undefined && NUMBER.test(text)) return types.BigDecimal.fromString(text);
        return bad("a number");
      case dataTypes.boolean:
        if (typeof value === "boolean") return value;
        if (value === 1 || value === 0) return value === 1;
        if (text !== undefined && /^(true|false)$/i.test(text)) return text.toLowerCase() === "true";
        return bad("true or false");
      case dataTypes.timestamp: {
        if (typeof value === "number" && Number.isFinite(value)) return new Date(value);
        const m = text === undefined ? null : TIMESTAMP.exec(text);
        if (!m) return bad("a date and time such as 2024-02-29 13:45:06");
        const zone = m[3] ? (m[3].toUpperCase() === "Z" ? "Z" : m[3].replace(/^([+-]\d{2})(\d{2})$/, "$1:$2")) : "Z";
        const date = new Date(`${m[1]}T${m[2] ?? "00:00:00"}${zone}`);
        if (Number.isNaN(date.getTime())) return bad("a valid date and time");
        return date;
      }
      case dataTypes.date:
        if (text === undefined || !/^-?\d{1,}-\d{2}-\d{2}$/.test(text)) return bad("a date such as 2024-02-29");
        return types.LocalDate.fromString(text);
      case dataTypes.time:
        if (text === undefined || !/^\d{1,2}:\d{2}(:\d{2}(\.\d{1,9})?)?$/.test(text)) return bad("a time such as 13:45:06");
        return types.LocalTime.fromString(text.length === 5 ? `${text}:00` : text);
      case dataTypes.uuid:
        if (text === undefined) return bad("a UUID");
        return types.Uuid.fromString(text);
      case dataTypes.timeuuid:
        if (text === undefined) return bad("a time-based UUID");
        return types.TimeUuid.fromString(text);
      case dataTypes.inet:
        if (text === undefined) return bad("an IP address");
        return types.InetAddress.fromString(text);
      case dataTypes.blob:
        if (text !== undefined && /^(0x|\\x)?([0-9a-f]{2})*$/i.test(text)) return Buffer.from(text.replace(/^(0x|\\x)/i, ""), "hex");
        return bad("bytes written as hex, such as 0x0a1b");
      case dataTypes.duration:
        if (text === undefined) return bad("a duration such as 1h30m");
        return types.Duration.fromString(text);
      case dataTypes.list:
      case dataTypes.set: {
        const items = structured(value, "array") ?? bad("a list, written as a JSON array");
        return (items as unknown[]).map((item, i) => prepareValue(item, type.info as ColumnType, `${column}[${i}]`));
      }
      case dataTypes.map: {
        const entries = structured(value, "object") ?? bad("a map, written as a JSON object");
        const [k, v] = type.info as [ColumnType, ColumnType];
        // Keys arrive as JSON object keys (text); the driver wants them as their own type.
        return new Map(Object.entries(entries as object).map(([key, item]) => [prepareValue(key, k, `${column} key`), prepareValue(item, v, `${column}.${key}`)]));
      }
      case dataTypes.tuple: {
        const items = structured(value, "array") ?? bad("a tuple, written as a JSON array");
        const parts = type.info as ColumnType[];
        if ((items as unknown[]).length !== parts.length) return bad(`a tuple of ${parts.length} values`);
        return types.Tuple.fromArray(parts.map((part, i) => prepareValue((items as unknown[])[i], part, `${column}[${i}]`)));
      }
      case dataTypes.udt: {
        const fields = structured(value, "object") ?? bad("a value written as a JSON object");
        const known = (type.info as { fields: { name: string; type: ColumnType }[] }).fields;
        const result: Record<string, unknown> = {};
        for (const [name, item] of Object.entries(fields as object)) {
          const field = known.find((f) => f.name === name);
          if (!field) return bad(`only the fields ${known.map((f) => f.name).join(", ")}`);
          result[name] = prepareValue(item, field.type, `${column}.${name}`);
        }
        return result;
      }
    }
  } catch (err) {
    if (err instanceof TesseraError) throw err;
    return bad(`a valid ${typeName(type)}`);
  }
  // Other types (vectors, custom types) go to the driver as given.
  return structured(value, "array") ?? value;
}

/** An array or object, or text holding one as JSON, or undefined. */
function structured(value: unknown, want: "array" | "object"): unknown {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (want === "array") return Array.isArray(parsed) ? parsed : undefined;
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
}

// --- Filtering and sorting in Tessera, for reads Cassandra can't do itself ---

/** Orders converted values: nulls last, numbers numerically, everything else as text. */
export function compareValues(a: unknown, b: unknown): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull || bNull) return aNull === bNull ? 0 : aNull ? 1 : -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  const x = typeof a === "string" ? a : JSON.stringify(a);
  const y = typeof b === "string" ? b : JSON.stringify(b);
  // Numbers too large for a double come back as text; compare those as numbers.
  if (INTEGER.test(x) && INTEGER.test(y)) {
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
