import { describe, expect, it } from "vitest";
import { clipboardText, displayCell, toTsv } from "./format";
import { canLoadMore, initialPages, loadFailed, loadStarted, MAX_LOADED_ROWS, pageArrived, restart } from "./pages";
import { describeFilter, filterForValue, nextSort, parseFilterValue } from "./query-model";
import { moveSelection, rangeOf, rowSelection, selectedValues } from "./selection";

describe("displayCell", () => {
  it("marks NULL, booleans, numbers and JSON", () => {
    expect(displayCell(null)).toEqual({ kind: "null", text: "NULL" });
    expect(displayCell(false)).toEqual({ kind: "bool", text: "false" });
    expect(displayCell(12.5)).toEqual({ kind: "number", text: "12.5" });
    expect(displayCell({ a: [1] })).toEqual({ kind: "json", text: '{"a":[1]}', full: '{\n  "a": [\n    1\n  ]\n}' });
  });

  it("uses the column type for exact numbers, dates and binary sent as strings", () => {
    expect(displayCell("9007199254740993", { type: "bigint" }).kind).toBe("number");
    expect(displayCell("12.30", { type: "numeric(10,2)" }).kind).toBe("number");
    expect(displayCell("2026-12-01 10:15:30+00", { type: "timestamp with time zone" }).kind).toBe("date");
    expect(displayCell("1 day", { type: "interval" }).kind).toBe("text");
    expect(displayCell("\\x01ff", { type: "bytea" })).toEqual({ kind: "binary", text: "binary · 2 bytes", full: "\\x01ff" });
    expect(displayCell("\\x01ff", { type: "text" }).kind).toBe("text");
  });

  it("keeps long and multi-line text on one line, with the full value aside", () => {
    expect(displayCell("a\nb")).toEqual({ kind: "text", text: "a ↵ b", full: "a\nb" });
    const long = "x".repeat(500);
    expect(displayCell(long).text).toHaveLength(201);
    expect(displayCell(long).full).toBe(long);
    expect(displayCell("short")).toEqual({ kind: "text", text: "short" });
  });
});

describe("copying", () => {
  it("copies NULL as empty and objects as JSON", () => {
    expect(clipboardText(null)).toBe("");
    expect(clipboardText({ a: 1 })).toBe('{"a":1}');
  });

  it("writes TSV that spreadsheets paste correctly", () => {
    expect(toTsv([[1, "a\tb"], [null, 'say "hi"\nnow']], ["id", "note"])).toBe('id\tnote\n1\t"a\tb"\n\t"say ""hi""\nnow"');
  });
});

describe("sorting and filtering", () => {
  it("cycles a column's sort, and adds to it with Shift", () => {
    expect(nextSort([], "a", false)).toEqual([{ field: "a", direction: "asc" }]);
    expect(nextSort([{ field: "a", direction: "asc" }], "a", false)).toEqual([{ field: "a", direction: "desc" }]);
    expect(nextSort([{ field: "a", direction: "desc" }], "a", false)).toEqual([]);
    expect(nextSort([{ field: "a", direction: "asc" }], "b", false)).toEqual([{ field: "b", direction: "asc" }]);
    const both = nextSort([{ field: "a", direction: "asc" }], "b", true);
    expect(both).toEqual([{ field: "a", direction: "asc" }, { field: "b", direction: "asc" }]);
    expect(nextSort(both, "a", true)).toEqual([{ field: "a", direction: "desc" }, { field: "b", direction: "asc" }]);
    expect(nextSort([{ field: "a", direction: "desc" }, { field: "b", direction: "asc" }], "a", true)).toEqual([{ field: "b", direction: "asc" }]);
  });

  it("turns typed filter values into the column's type", () => {
    expect(parseFilterValue("42", "eq", { type: "integer" })).toEqual({ value: 42 });
    expect(parseFilterValue("3.5", "gt", { type: "double precision" })).toEqual({ value: 3.5 });
    expect(parseFilterValue("12.30", "eq", { type: "numeric(10,2)" })).toEqual({ value: "12.30" });
    expect(parseFilterValue("9007199254740993", "eq", { type: "bigint" })).toEqual({ value: "9007199254740993" });
    expect(parseFilterValue("abc", "eq", { type: "integer" })).toEqual({ error: "Enter a number." });
    expect(parseFilterValue("yes", "eq", { type: "boolean" })).toEqual({ value: true });
    expect(parseFilterValue("42", "contains", { type: "integer" })).toEqual({ value: "42" });
    expect(parseFilterValue("", "isNull")).toEqual({});
    expect(parseFilterValue(" x ", "eq", { type: "text" })).toEqual({ value: " x " });
  });

  it("describes filters and builds one from a cell", () => {
    expect(describeFilter({ field: "name", op: "contains", value: "ann" })).toBe('name contains "ann"');
    expect(describeFilter({ field: "n", op: "gte", value: 5 })).toBe("n ≥ 5");
    expect(describeFilter({ field: "n", op: "isNull" })).toBe("n is NULL");
    expect(filterForValue("n", null)).toEqual({ field: "n", op: "isNull" });
    expect(filterForValue("n", 3)).toEqual({ field: "n", op: "eq", value: 3 });
  });
});

describe("selection", () => {
  it("extends with Shift and collapses otherwise, inside the grid", () => {
    const start = { anchor: { row: 2, col: 1 }, focus: { row: 2, col: 1 } };
    const extended = moveSelection(start, { row: 4, col: 0 }, true, 10, 3);
    expect(rangeOf(extended)).toEqual({ top: 2, bottom: 4, left: 0, right: 1 });
    expect(moveSelection(extended, { row: 99, col: 9 }, false, 10, 3)).toEqual({ anchor: { row: 9, col: 2 }, focus: { row: 9, col: 2 } });
  });

  it("collects the selected values for copying", () => {
    const rows = [{ a: 1, b: 2, c: 3 }, { a: 4, b: 5, c: 6 }];
    const range = rangeOf(rowSelection(1, 1, 3));
    expect(selectedValues(range, rows, ["a", "b", "c"], (r, c) => r[c as keyof typeof r])).toEqual([[4, 5, 6]]);
    expect(selectedValues({ top: 0, bottom: 1, left: 1, right: 2 }, rows, ["a", "b", "c"], (r, c) => r[c as keyof typeof r])).toEqual([
      [2, 3],
      [5, 6],
    ]);
  });
});

describe("page loading", () => {
  const page = (n: number, next?: string) => ({
    records: Array.from({ length: n }, (_, i) => ({ i })),
    fields: [{ name: "i", type: "int", nullable: false, isPrimaryKey: true }],
    ...(next ? { nextCursor: next } : {}),
  });

  it("appends pages until the server has no more", () => {
    let s = loadStarted(initialPages());
    expect(canLoadMore(s)).toBe(false);
    s = pageArrived(s, 0, page(3, "c1"));
    expect(s).toMatchObject({ cursor: "c1", done: false, loading: false });
    expect(canLoadMore(s)).toBe(true);
    s = pageArrived(loadStarted(s), 0, page(2));
    expect(s.rows).toHaveLength(5);
    expect(s.done).toBe(true);
    expect(canLoadMore(s)).toBe(false);
  });

  it("drops pages and errors from an earlier sort or filter", () => {
    const old = loadStarted(initialPages());
    const fresh = loadStarted(restart(old));
    expect(pageArrived(fresh, 0, page(3))).toBe(fresh);
    expect(loadFailed(fresh, 0, { code: "internal", message: "x" })).toBe(fresh);
    expect(loadFailed(fresh, 1, { code: "internal", message: "x" })).toMatchObject({ loading: false, error: { message: "x" } });
  });

  it("stops at the in-memory limit", () => {
    const big = { ...initialPages(), rows: Array.from({ length: MAX_LOADED_ROWS - 100 }, () => ({})), cursor: "c" };
    const s = pageArrived(big, 0, page(500, "more"));
    expect(s.rows).toHaveLength(MAX_LOADED_ROWS);
    expect(s).toMatchObject({ capped: true, done: true, cursor: undefined });
  });
});

describe("sortRows (query results)", () => {
  it("sorts numbers and numeric text by value, keeps NULLs last, and is stable", async () => {
    const { sortRows } = await import("./query-model");
    const rows = [
      { id: 1, n: "10.50", s: "b" },
      { id: 2, n: null, s: "a" },
      { id: 3, n: "9", s: "b" },
      { id: 4, n: 100, s: "a" },
    ];
    expect(sortRows(rows, [{ field: "n", direction: "asc" }]).map((r) => r.id)).toEqual([3, 1, 4, 2]);
    expect(sortRows(rows, [{ field: "n", direction: "desc" }]).map((r) => r.id)).toEqual([4, 1, 3, 2]);
    expect(sortRows(rows, [{ field: "s", direction: "asc" }, { field: "id", direction: "desc" }]).map((r) => r.id)).toEqual([4, 2, 3, 1]);
    expect(sortRows(rows, [])).toBe(rows);
  });
});
