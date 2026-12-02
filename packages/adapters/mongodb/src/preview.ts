import { BSON, type Binary, type Decimal128, type Long, type ObjectId } from "mongodb";

const { EJSON } = BSON;

const IDENT = /^[A-Za-z_$][\w$]*$/;

/**
 * A BSON value written the way the Mongo shell would, for previews:
 * `{ _id: ObjectId("…"), at: ISODate("…"), name: "it's" }`.
 */
export function shellLiteral(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return `ISODate(${JSON.stringify(value.toISOString())})`;
  if (Array.isArray(value)) return `[${value.map(shellLiteral).join(", ")}]`;
  const type = (value as { _bsontype?: string })._bsontype;
  switch (type) {
    case "ObjectId":
      return `ObjectId(${JSON.stringify((value as ObjectId).toHexString())})`;
    case "Int32":
    case "Double":
      return String((value as { value: number }).value);
    case "Long":
      return `NumberLong(${JSON.stringify((value as Long).toString())})`;
    case "Decimal128":
      return `NumberDecimal(${JSON.stringify((value as Decimal128).toString())})`;
    case "Binary": {
      const b = value as Binary;
      if (b.sub_type === 4) return `UUID(${JSON.stringify(b.toUUID().toHexString(true))})`;
      return `BinData(${b.sub_type}, ${JSON.stringify(Buffer.from(b.buffer.subarray(0, b.position)).toString("base64"))})`;
    }
    case undefined: {
      const entries = Object.entries(value as object).map(([k, v]) => `${IDENT.test(k) ? k : JSON.stringify(k)}: ${shellLiteral(v)}`);
      return entries.length ? `{ ${entries.join(", ")} }` : "{}";
    }
  }
  return EJSON.stringify(value, { relaxed: false });
}
