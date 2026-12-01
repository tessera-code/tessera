import pg, { type CustomTypesConfig } from "pg";

// Type OIDs from pg_type.
const OID = {
  bytea: 17,
  int8: 20,
  date: 1082,
  time: 1083,
  timestamp: 1114,
  timestamptz: 1184,
  interval: 1186,
  timetz: 1266,
  int8Array: 1016,
  byteaArray: 1001,
  dateArray: 1182,
  timeArray: 1183,
  timestampArray: 1115,
  timestamptzArray: 1185,
  intervalArray: 1187,
  timetzArray: 1270,
  textArray: 1009,
} as const;

/** Kept as Postgres prints them: exact, and the same text the user would see in psql. */
const AS_TEXT = new Set<number>([OID.bytea, OID.date, OID.time, OID.timestamp, OID.timestamptz, OID.interval, OID.timetz]);
const AS_TEXT_ARRAY = new Set<number>([
  OID.byteaArray,
  OID.dateArray,
  OID.timeArray,
  OID.timestampArray,
  OID.timestamptzArray,
  OID.intervalArray,
  OID.timetzArray,
]);

const identity = (value: string): string => value;

// pg-types' TypeId enum leaves out array types, but the parsers exist.
const textArray = pg.types.getTypeParser(OID.textArray as unknown as Parameters<typeof pg.types.getTypeParser>[0], "text") as (
  value: string,
) => (string | null)[];

/** int8 as a number when it fits exactly, otherwise as a string. */
function parseInt8(value: string): number | string {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : value;
}

/**
 * Type parsers for every pool and client this adapter opens (not the global
 * pg defaults, which other code might rely on). Values come back
 * JSON-compatible: no Date objects, Buffers or precision loss. numeric stays a
 * string, which is pg's default.
 */
export const typeParsers: CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: "text" | "binary") => {
    if (AS_TEXT.has(oid)) return identity;
    if (AS_TEXT_ARRAY.has(oid)) return textArray;
    if (oid === OID.int8) return parseInt8;
    if (oid === OID.int8Array) return (value: string) => textArray(value).map((v) => (v === null ? v : parseInt8(v)));
    return pg.types.getTypeParser(oid, format);
  }) as CustomTypesConfig["getTypeParser"],
};

/** Final safety net: turns anything a parser still produced into JSON-compatible data. */
export function toJsonSafe(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return typeof value === "bigint" ? value.toString() : value;
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return `\\x${Buffer.from(value).toString("hex")}`;
  if (Array.isArray(value)) return value.map(toJsonSafe);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJsonSafe(v)]));
}
