import { describe, expect, it } from "vitest";
import { documentText, newDocumentText, parseDocument, treeNode } from "./document-model";

describe("parseDocument", () => {
  it("accepts one JSON object", () => {
    expect(parseDocument('{ "a": { "$oid": "65f1c0ffee00000000000001" } }')).toEqual({ ok: true, value: { a: { $oid: "65f1c0ffee00000000000001" } } });
  });

  it("says where invalid JSON goes wrong, and refuses anything but an object", () => {
    const bad = parseDocument('{\n  "a": 1,\n  "b": \n}');
    expect(bad).toMatchObject({ ok: false, line: 4, column: 1 });
    expect(bad.ok ? "" : bad.message).toBe('Expected a value but found "}" (line 4, column 1).');
    expect(parseDocument("[1, 2]")).toMatchObject({ ok: false, message: expect.stringMatching(/JSON object/) });
    expect(parseDocument("")).toMatchObject({ ok: false });
  });
});

describe("treeNode", () => {
  it("shows Extended JSON values by their type, and nests objects and arrays", () => {
    const doc = {
      _id: { $oid: "65f1c0ffee00000000000001" },
      at: { $date: "2026-12-01T10:15:30.123Z" },
      price: { $numberDecimal: "12.30" },
      big: { $numberLong: "9007199254740993" },
      n: 5,
      tags: ["a", null],
      wrapper: { $oid: "x", extra: 1 },
    };
    const root = treeNode("document", doc);
    expect(root.type).toBe("Object · 7 fields");
    expect(root.children?.map((c) => [c.label, c.type, c.value])).toEqual([
      ["_id", "ObjectId", 'ObjectId("65f1c0ffee00000000000001")'],
      ["at", "Date", "2026-12-01T10:15:30.123Z"],
      ["price", "Decimal128", "12.30"],
      ["big", "Int64", "9007199254740993"],
      ["n", "Int", "5"],
      ["tags", "Array · 2 items", undefined],
      // Not a typed value: a $oid key alongside others is an ordinary object.
      ["wrapper", "Object · 2 fields", undefined],
    ]);
    expect(root.children?.[5]?.children?.map((c) => [c.label, c.type])).toEqual([
      ["0", "String"],
      ["1", "Null"],
    ]);
  });
});

describe("templates", () => {
  it("pretty-prints, and starts new documents with the collection's fields", () => {
    expect(documentText({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(
      JSON.parse(
        newDocumentText([
          { name: "_id", type: "objectId" },
          { name: "name", type: "string" },
          { name: "tags", type: "array" },
          { name: "at", type: "date" },
        ]),
      ),
    ).toEqual({ name: "", tags: [], at: null });
  });
});

describe("jsonError", () => {
  it("finds the first mistake and what was expected", async () => {
    const { jsonError } = await import("./document-model");
    expect(jsonError('{ "a": 1, }')).toEqual({ at: 10, expected: 'a string in double quotes' });
    expect(jsonError("{ 'a': 1 }")).toEqual({ at: 2, expected: "a string in double quotes" });
    expect(jsonError('{ "a": 1 "b": 2 }')).toEqual({ at: 9, expected: '"," or "}"' });
    expect(jsonError('{ "a": tru }')).toEqual({ at: 7, expected: "a value" });
    expect(jsonError('{ "a": 1 } x')).toEqual({ at: 11, expected: "the end" });
  });
});
