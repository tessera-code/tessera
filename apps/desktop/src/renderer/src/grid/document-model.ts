/**
 * The document editor's rules, kept free of React and Monaco so they can be
 * tested. Documents are relaxed Extended JSON: typed values are objects such
 * as { "$oid": "…" } or { "$date": "…" }.
 */

export type ParsedDocument = { ok: true; value: Record<string, unknown> } | { ok: false; message: string; line: number; column: number };

/** Parses the editor's text: it must be one JSON object. Errors say where, for the editor to mark. */
export function parseDocument(text: string): ParsedDocument {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    const { at, expected } = jsonError(text);
    const before = text.slice(0, at);
    const line = before.split("\n").length;
    const column = at - before.lastIndexOf("\n");
    const found = at >= text.length ? "the end" : JSON.stringify(text[at]);
    return { ok: false, message: `Expected ${expected} but found ${found} (line ${line}, column ${column}).`, line, column };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, message: "A document must be a JSON object: { … }.", line: 1, column: 1 };
  }
  return { ok: true, value: value as Record<string, unknown> };
}

/**
 * Where JSON text first goes wrong, and what should have been there.
 * (JSON.parse's messages don't always give a position.)
 */
export function jsonError(text: string): { at: number; expected: string } {
  let i = 0;
  const fail = (expected: string): never => {
    throw { at: i, expected };
  };
  const space = () => {
    while (i < text.length && /\s/.test(text[i]!)) i++;
  };
  const literal = (word: string) => {
    if (text.startsWith(word, i)) i += word.length;
    else fail("a value");
  };
  const string = () => {
    if (text[i] !== '"') fail("a string in double quotes");
    i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\n") fail('a closing "');
      if (text[i] === "\\") {
        i++;
        if (text[i] === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 1, i + 5))) fail("4 hex digits after \\u");
          i += 4;
        } else if (!'"\\/bfnrt'.includes(text[i] ?? "")) fail("an escape such as \\n or \\\"");
      }
      i++;
    }
    if (i >= text.length) fail('a closing "');
    i++;
  };
  const value = (): void => {
    space();
    const c = text[i];
    if (c === "{") {
      i++;
      space();
      if (text[i] === "}") return void i++;
      for (;;) {
        space();
        string();
        space();
        if (text[i] !== ":") fail('":"');
        i++;
        value();
        space();
        if (text[i] === ",") i++;
        else if (text[i] === "}") return void i++;
        else fail('"," or "}"');
      }
    }
    if (c === "[") {
      i++;
      space();
      if (text[i] === "]") return void i++;
      for (;;) {
        value();
        space();
        if (text[i] === ",") i++;
        else if (text[i] === "]") return void i++;
        else fail('"," or "]"');
      }
    }
    if (c === '"') return string();
    if (c === "t") return literal("true");
    if (c === "f") return literal("false");
    if (c === "n") return literal("null");
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (m) i += m[0].length;
    else fail("a value");
  };
  try {
    value();
    space();
    if (i < text.length) fail("the end");
  } catch (err) {
    if (typeof err === "object" && err !== null && "at" in err) return err as { at: number; expected: string };
    throw err;
  }
  return { at: text.length, expected: "valid JSON" };
}

/** The editor's starting text: pretty-printed with 2 spaces. */
export function documentText(doc: Record<string, unknown>): string {
  return JSON.stringify(doc, null, 2);
}

export interface TreeNode {
  /** The field name or array index. */
  label: string;
  /** e.g. "ObjectId", "Date", "Int", "String", "Object · 3 fields". */
  type: string;
  /** One-line value for leaves. */
  value?: string;
  /** Nested fields or items. */
  children?: TreeNode[];
}

/** Typed values in relaxed Extended JSON: wrapper key → how to show it. */
const WRAPPERS: Record<string, (v: unknown) => [type: string, value: string]> = {
  $oid: (v) => ["ObjectId", `ObjectId("${String(v)}")`],
  $date: (v) => ["Date", typeof v === "object" && v !== null && "$numberLong" in v ? new Date(Number((v as { $numberLong: string }).$numberLong)).toISOString() : String(v)],
  $numberDecimal: (v) => ["Decimal128", String(v)],
  $numberLong: (v) => ["Int64", String(v)],
  $numberInt: (v) => ["Int32", String(v)],
  $numberDouble: (v) => ["Double", String(v)],
  $uuid: (v) => ["UUID", String(v)],
  $binary: (v) => ["Binary", `subtype ${(v as { subType?: string }).subType ?? "00"} · ${Math.floor((String((v as { base64?: string }).base64 ?? "").length * 3) / 4)} bytes`],
  $timestamp: (v) => ["Timestamp", JSON.stringify(v)],
  $regularExpression: (v) => ["Regex", `/${(v as { pattern?: string }).pattern ?? ""}/${(v as { options?: string }).options ?? ""}`],
  $minKey: () => ["MinKey", "MinKey"],
  $maxKey: () => ["MaxKey", "MaxKey"],
};

/** A typed Extended JSON value ({ "$oid": … }), shown as one leaf. */
function wrapped(value: Record<string, unknown>): [string, string] | undefined {
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0]! in WRAPPERS) return WRAPPERS[keys[0]!]!(value[keys[0]!]);
  return undefined;
}

/** One value as a tree node. */
export function treeNode(label: string, value: unknown): TreeNode {
  if (value === null || value === undefined) return { label, type: "Null", value: "null" };
  if (typeof value === "string") return { label, type: "String", value: JSON.stringify(value) };
  if (typeof value === "boolean") return { label, type: "Boolean", value: String(value) };
  if (typeof value === "number") return { label, type: Number.isInteger(value) ? "Int" : "Double", value: String(value) };
  if (Array.isArray(value)) {
    return { label, type: `Array · ${value.length} ${value.length === 1 ? "item" : "items"}`, children: value.map((v, i) => treeNode(String(i), v)) };
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const typed = wrapped(record);
    if (typed) return { label, type: typed[0], value: typed[1] };
    const entries = Object.entries(record);
    return { label, type: `Object · ${entries.length} ${entries.length === 1 ? "field" : "fields"}`, children: entries.map(([k, v]) => treeNode(k, v)) };
  }
  return { label, type: typeof value, value: String(value) };
}

/** A new document's starting text: the fields the collection has, empty, so they're easy to fill in. */
export function newDocumentText(fields: readonly { name: string; type: string }[]): string {
  const doc: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.name === "_id") continue;
    doc[f.name] = f.type === "string" ? "" : f.type === "array" ? [] : f.type === "object" ? {} : null;
  }
  return documentText(doc);
}
