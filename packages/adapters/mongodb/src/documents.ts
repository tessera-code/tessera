import { BSON, Decimal128, Double, Long, type Document } from "mongodb";
import { TesseraError, type DataRecord } from "@tessera/core";
import { bsonType, toNested } from "./values.js";

const { EJSON } = BSON;

/**
 * Whole documents for the document editor, as relaxed Extended JSON: every
 * value keeps its type ({ "$oid": … }, { "$date": … }), with numbers plain.
 */
export function toDocumentJson(doc: Document): DataRecord {
  return toNested(doc) as DataRecord;
}

/** Edited Extended JSON as a document. */
export function fromDocumentJson(json: DataRecord): Document {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new TesseraError("invalid-input", "A document must be a JSON object: { … }.");
  }
  try {
    return EJSON.deserialize(json, { relaxed: true }) as Document;
  } catch (err) {
    throw new TesseraError("invalid-input", `The document isn't valid Extended JSON: ${(err as Error).message}`, { cause: err });
  }
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date) && !("_bsontype" in v);

/**
 * Plain JSON numbers lose whether they were doubles, longs or decimals (2.0
 * reads as 2). Where `before` held such a number at the same place, the
 * edited number gets that type back, so editing a document doesn't change
 * types the user never touched.
 */
export function keepNumberTypes(after: unknown, before: unknown): unknown {
  if (typeof after === "number") {
    switch (bsonType(before)) {
      case "double":
        return new Double(after);
      case "long":
        return Number.isSafeInteger(after) ? Long.fromNumber(after) : after;
      case "decimal":
        return Decimal128.fromString(String(after));
    }
    return after;
  }
  if (Array.isArray(after) && Array.isArray(before)) return after.map((v, i) => keepNumberTypes(v, before[i]));
  if (isPlain(after) && isPlain(before)) {
    for (const k of Object.keys(after)) {
      if (Object.hasOwn(before, k)) Object.defineProperty(after, k, { value: keepNumberTypes(after[k], before[k]), enumerable: true, writable: true, configurable: true });
    }
  }
  return after;
}

/** Whether two _id values are the same (by their Extended JSON). */
export function sameId(a: unknown, b: unknown): boolean {
  return EJSON.stringify({ v: a }, { relaxed: false }) === EJSON.stringify({ v: b }, { relaxed: false });
}
