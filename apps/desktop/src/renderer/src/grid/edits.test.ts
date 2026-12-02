import { describe, expect, it } from "vitest";
import {
  addInsert,
  afterApply,
  cellValue,
  changeCount,
  duplicateValues,
  editText,
  isDeleted,
  noEdits,
  parseEditValue,
  removeInserts,
  setCell,
  setInsertCell,
  toChangeSet,
  toggleDeletes,
} from "./edits";

const keys = ["id"];
const row1 = { id: 1, name: "Ann", score: 5 };
const row2 = { id: 2, name: "Bob", score: null };

describe("staged edits", () => {
  it("stages cell changes per row and drops edits back to the original", () => {
    let e = setCell(noEdits, row1, keys, "name", "Anna");
    e = setCell(e, row1, keys, "score", 6);
    expect(cellValue(e, row1, keys, "name")).toEqual({ value: "Anna", changed: true });
    expect(cellValue(e, row1, keys, "id")).toEqual({ value: 1, changed: false });
    expect(toChangeSet(e)).toEqual({ updates: [{ key: { id: 1 }, changes: { name: "Anna", score: 6 } }] });
    e = setCell(e, row1, keys, "name", "Ann");
    e = setCell(e, row1, keys, "score", 5);
    expect(changeCount(e)).toBe(0);
    expect(toChangeSet(e)).toEqual({});
  });

  it("deletes rows (dropping their updates) and restores them", () => {
    let e = setCell(noEdits, row1, keys, "name", "x");
    e = toggleDeletes(e, [row1, row2], keys);
    expect(isDeleted(e, row1, keys)).toBe(true);
    expect(e.updates).toEqual({});
    expect(setCell(e, row1, keys, "name", "y")).toBe(e);
    e = toggleDeletes(e, [row1, row2], keys);
    expect(changeCount(e)).toBe(0);
  });

  it("adds, fills and removes new rows", () => {
    let e = addInsert(addInsert(noEdits), { name: "copy" });
    e = setInsertCell(e, 1, "id", 10);
    e = setInsertCell(e, 2, "name", undefined);
    expect(toChangeSet(e)).toEqual({ inserts: [{ id: 10 }, {}] });
    expect(removeInserts(e, new Set([1])).inserts.map((i) => i.id)).toEqual([2]);
  });

  it("keeps only the failed edits after a partial apply", () => {
    let e = setCell(noEdits, row1, keys, "name", "x");
    e = setCell(e, row2, keys, "name", "y");
    e = toggleDeletes(e, [{ id: 3 }], keys);
    e = addInsert(addInsert(e, { id: 4 }), { id: 5 });
    const left = afterApply(e, [
      { kind: "update", index: 1, error: { code: "internal", message: "x" } },
      { kind: "insert", index: 0, error: { code: "constraint-violation", message: "dup" } },
    ]);
    expect(toChangeSet(left)).toEqual({ updates: [{ key: { id: 2 }, changes: { name: "y" } }], inserts: [{ id: 4 }] });
  });

  it("duplicates a row without its key", () => {
    expect(duplicateValues(row1, keys)).toEqual({ name: "Ann", score: 5 });
  });
});

describe("typed values", () => {
  it("parses by column type, with empty meaning NULL outside text columns", () => {
    expect(parseEditValue("42", { type: "integer" })).toEqual({ value: 42 });
    expect(parseEditValue("12.30", { type: "numeric(10,2)" })).toEqual({ value: "12.30" });
    expect(parseEditValue("x", { type: "integer" })).toEqual({ error: "Enter a number." });
    expect(parseEditValue("", { type: "integer" })).toEqual({ value: null });
    expect(parseEditValue("", { type: "text" })).toEqual({ value: "" });
    expect(parseEditValue("no", { type: "boolean" })).toEqual({ value: false });
    expect(parseEditValue('{"a":[1]}', { type: "jsonb" })).toEqual({ value: { a: [1] } });
    expect(parseEditValue("{oops", { type: "json" })).toEqual({ error: "That isn't valid JSON." });
    expect(parseEditValue(" keep spaces ", { type: "character varying(20)" })).toEqual({ value: " keep spaces " });
    expect(parseEditValue("2026-01-01", { type: "date" })).toEqual({ value: "2026-01-01" });
  });

  it("gives the editor text for any value", () => {
    expect(editText(null)).toBe("");
    expect(editText({ a: 1 })).toBe('{"a":1}');
    expect(editText(3)).toBe("3");
  });
});

describe("describeChanges", () => {
  it("lists deletes, updates and inserts in apply order", async () => {
    const { describeChanges } = await import("./edits");
    let e = addInsert(noEdits);
    e = addInsert(e, { name: "it's" });
    e = setCell(e, row1, keys, "score", null);
    e = toggleDeletes(e, [row2], keys);
    expect(describeChanges(e)).toEqual([
      "Delete the row with id = 2",
      "Update the row with id = 1: set score = NULL",
      "Insert a row with default values",
      "Insert a row: name = 'it's'",
    ]);
  });
});

describe("MySQL types", () => {
  it("treats TINYINT(1) as a boolean that takes true/false or numbers", () => {
    expect(parseEditValue("true", { type: "tinyint(1)" })).toEqual({ value: 1 });
    expect(parseEditValue("0", { type: "tinyint(1)" })).toEqual({ value: 0 });
    expect(parseEditValue("7", { type: "tinyint unsigned" })).toEqual({ value: 7 });
    expect(parseEditValue("x", { type: "mediumint" })).toEqual({ error: "Enter a number." });
  });
});
