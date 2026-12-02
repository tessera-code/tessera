import type { FieldPacket } from "mysql2";

/**
 * Makes a value JSON-compatible: binary (BLOB, BINARY, BIT) becomes "\x…"
 * hex text, BigInt becomes text. Dates already arrive as text (dateStrings).
 */
export function toJsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (Buffer.isBuffer(value)) return `\\x${value.toString("hex")}`;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJsonSafe(v)]));
  return value;
}

/** mysql2's type names, as MySQL itself writes them. */
const TYPE_NAMES: Record<string, string> = {
  DECIMAL: "decimal",
  NEWDECIMAL: "decimal",
  TINY: "tinyint",
  SHORT: "smallint",
  INT24: "mediumint",
  LONG: "int",
  LONGLONG: "bigint",
  FLOAT: "float",
  DOUBLE: "double",
  NULL: "null",
  TIMESTAMP: "timestamp",
  TIMESTAMP2: "timestamp",
  DATE: "date",
  NEWDATE: "date",
  TIME: "time",
  TIME2: "time",
  DATETIME: "datetime",
  DATETIME2: "datetime",
  YEAR: "year",
  VARCHAR: "varchar",
  VAR_STRING: "varchar",
  STRING: "char",
  BIT: "bit",
  JSON: "json",
  ENUM: "enum",
  SET: "set",
  GEOMETRY: "geometry",
  VECTOR: "vector",
};

/** Binary character set: BLOB and BINARY columns, as opposed to TEXT and CHAR. */
const BINARY_CHARSET = 63;

/** A result column's type name, e.g. "bigint", "varchar", "text", "blob", "json". */
export function typeName(field: Pick<FieldPacket, "typeName" | "characterSet" | "extendedFormat" | "extendedTypeName">): string {
  if (field.extendedFormat) return field.extendedFormat;
  if (field.extendedTypeName) return field.extendedTypeName;
  const raw = (field.typeName ?? "").toUpperCase();
  if (raw.endsWith("BLOB")) return field.characterSet === BINARY_CHARSET ? "blob" : "text";
  if ((raw === "VAR_STRING" || raw === "STRING") && field.characterSet === BINARY_CHARSET) return raw === "STRING" ? "binary" : "varbinary";
  return TYPE_NAMES[raw] ?? (raw.toLowerCase() || "unknown");
}
