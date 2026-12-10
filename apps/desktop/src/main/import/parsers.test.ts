import { describe, expect, it } from "vitest";
import { CsvParser, detectDelimiter } from "./csv-parser";
import { JsonRecordParser } from "./json-parser";

/** Parses `text` fed in pieces of `size` characters, to cover values split across chunks. */
function csv(text: string, delimiter = ",", size = text.length || 1): string[][] {
  const parser = new CsvParser(delimiter);
  const rows: string[][] = [];
  for (let i = 0; i < text.length; i += size) rows.push(...parser.push(text.slice(i, i + size)));
  rows.push(...parser.end());
  return rows;
}

function json(text: string, size = text.length || 1): Record<string, unknown>[] {
  const parser = new JsonRecordParser();
  const records: Record<string, unknown>[] = [];
  for (let i = 0; i < text.length; i += size) records.push(...parser.push(text.slice(i, i + size)));
  records.push(...parser.end());
  return records;
}

describe("CsvParser", () => {
  const tricky = 'id,text\r\n1,"Grace, R."\r\n2,"say ""hi"""\n3,"two\r\nlines"\r4,\n5,""\n\n';
  const expected = [
    ["id", "text"],
    ["1", "Grace, R."],
    ["2", 'say "hi"'],
    ["3", "two\r\nlines"],
    ["4", ""],
    ["5", ""],
  ];

  it("reads quoted fields, doubled quotes, line breaks in values and every kind of line end", () => {
    expect(csv(tricky)).toEqual(expected);
  });

  it.each([1, 2, 3, 7])("gives the same rows when the text arrives %i characters at a time", (size) => {
    expect(csv(tricky, ",", size)).toEqual(expected);
  });

  it("keeps a last row without a line break, and trailing empty fields", () => {
    expect(csv("a,b\n1,")).toEqual([["a", "b"], ["1", ""]]);
  });

  it("skips blank lines but keeps a line holding an empty quoted value", () => {
    expect(csv('a\n\n\n""\nb\n')).toEqual([["a"], [""], ["b"]]);
  });

  it("keeps stray quotes in unquoted values, and text after a closing quote", () => {
    expect(csv('5" screen,"a"b\n')).toEqual([['5" screen', "ab"]]);
  });

  it("uses the separator it's given", () => {
    expect(csv("a;b\t c\n", ";")).toEqual([["a", "b\t c"]]);
    expect(csv("a;b\t c\n", "\t")).toEqual([["a;b", " c"]]);
  });

  it("refuses a file that ends inside a quoted value", () => {
    expect(() => csv('a,"open\n')).toThrow(/never closed/);
  });
});

describe("detectDelimiter", () => {
  it.each([
    ["id,name\n1,a\n", ","],
    ["id;name;price\n1;a;2,5\n", ";"],
    ["id\tname\n1\ta, b\n", "\t"],
    ["id|name\n1|a\n", "|"],
    ["just one column\nrow\n", ","],
  ])("finds the separator in %j", (sample, delimiter) => {
    expect(detectDelimiter(sample)).toBe(delimiter);
  });

  it("prefers a separator that splits every line the same way", () => {
    // Commas appear in the values, but only semicolons split each line into the same fields.
    expect(detectDelimiter("name;city\nAda, Countess;London\nAlan;Wilmslow, Cheshire, UK\n")).toBe(";");
  });
});

describe("JsonRecordParser", () => {
  const array = '[\n  {"id": 1, "name": "a, [b]"},\n  {"id": 2, "tags": ["x", "y"], "nested": {"q": "\\"}"}}\n]\n';
  const records = [
    { id: 1, name: "a, [b]" },
    { id: 2, tags: ["x", "y"], nested: { q: '"}' } },
  ];

  it("reads an array of objects", () => {
    expect(json(array)).toEqual(records);
  });

  it.each([1, 2, 5])("gives the same records when the text arrives %i characters at a time", (size) => {
    expect(json(array, size)).toEqual(records);
  });

  it("reads JSON Lines, skipping blank lines", () => {
    expect(json('{"id":1}\r\n\n{"id":2}\n', 3)).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("reads an empty array", () => {
    expect(json(" [ ] ")).toEqual([]);
  });

  it("refuses files that aren't records", () => {
    expect(() => json('"text"')).toThrow(/array of objects/);
    expect(() => json("[1, 2]")).toThrow("Record 1 of the file isn't an object");
    expect(() => json('[{"a":1},]')).toThrow(/empty item after record 1/);
    expect(() => json('[{"a":1}')).toThrow(/cut short/);
    expect(() => json('[{"a":1}] x')).toThrow(/more after its array/);
    expect(() => json('{"a":1}\n{"a":\n')).toThrow(/Record 2 of the file isn't valid JSON/);
  });
});
