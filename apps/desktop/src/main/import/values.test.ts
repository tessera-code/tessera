import { describe, expect, it } from "vitest";
import { cellKind, columnKind, convertCell, displayCell } from "./values";

describe("cellKind", () => {
  it.each([
    [null, null],
    ["", null],
    ["42", "integer"],
    ["-7", "integer"],
    ["007", "text"],
    ["2.5", "number"],
    ["1e3", "number"],
    [".5", "number"],
    ["TRUE", "boolean"],
    ["yes", "text"],
    ["2024-02-29", "date"],
    ["2023-02-29", "text"],
    ["2024-02-29T13:45", "datetime"],
    ["2024-02-29 13:45:06.123+02:00", "datetime"],
    ["2024-02-29 25:00", "text"],
    ["hello", "text"],
    [3, "integer"],
    [3.25, "number"],
    [false, "boolean"],
    [new Date(Date.UTC(2024, 1, 29)), "date"],
    [new Date(Date.UTC(2024, 1, 29, 13, 45)), "datetime"],
    [{ a: 1 }, "text"],
  ] as const)("sees %j as %s", (value, kind) => {
    expect(cellKind(value)).toBe(kind);
  });
});

describe("columnKind", () => {
  it("keeps one kind, widens integers and dates, and falls back to text", () => {
    expect(columnKind(new Set(["integer"]))).toBe("integer");
    expect(columnKind(new Set(["integer", "number"]))).toBe("number");
    expect(columnKind(new Set(["date", "datetime"]))).toBe("datetime");
    expect(columnKind(new Set(["integer", "boolean"]))).toBe("text");
    expect(columnKind(new Set())).toBe("text");
  });
});

describe("convertCell", () => {
  it("turns empty cells into null whatever the kind", () => {
    expect(convertCell("", "integer")).toBeNull();
    expect(convertCell(null, "text")).toBeNull();
  });

  it("reads numbers, keeping integers too big for a double as text", () => {
    expect(convertCell(" 42 ", "integer")).toBe(42);
    expect(convertCell("+5", "integer")).toBe(5);
    expect(convertCell("12345678901234567890", "integer")).toBe("12345678901234567890");
    expect(convertCell("2.50", "number")).toBe(2.5);
    expect(convertCell(7, "number")).toBe(7);
    expect(() => convertCell("2.5", "integer")).toThrow("isn't a whole number");
    expect(() => convertCell("1,5", "number")).toThrow("isn't a number");
  });

  it("reads true and false in their usual spellings", () => {
    expect(["true", "Yes", "Y", "1", 1, true].map((v) => convertCell(v, "boolean"))).toEqual([true, true, true, true, true, true]);
    expect(["FALSE", "no", "0", 0, false].map((v) => convertCell(v, "boolean"))).toEqual([false, false, false, false, false]);
    expect(() => convertCell("maybe", "boolean")).toThrow("isn't true or false");
  });

  it("writes dates and times in the form every engine reads", () => {
    expect(convertCell("2024-02-29", "date")).toBe("2024-02-29");
    expect(convertCell("2024-02-29T13:45", "datetime")).toBe("2024-02-29 13:45:00");
    expect(convertCell("2024-02-29", "datetime")).toBe("2024-02-29 00:00:00");
    expect(convertCell("2024-02-29 13:45:06.5", "datetime")).toBe("2024-02-29 13:45:06.5");
    expect(convertCell("2024-02-29T23:30:00+0200", "datetime")).toBe("2024-02-29 21:30:00");
    expect(convertCell("2024-03-01T00:30:00Z", "date")).toBe("2024-03-01");
    expect(convertCell(new Date(Date.UTC(2024, 1, 29, 13, 45, 6, 250)), "datetime")).toBe("2024-02-29 13:45:06.250");
    expect(() => convertCell("29/02/2024", "date")).toThrow("isn't a date");
  });

  it("writes anything as text, objects as JSON", () => {
    expect(convertCell(2.5, "text")).toBe("2.5");
    expect(convertCell(true, "text")).toBe("true");
    expect(convertCell({ a: [1] }, "text")).toBe('{"a":[1]}');
    expect(convertCell(new Date(Date.UTC(2024, 1, 29)), "text")).toBe("2024-02-29");
  });
});

describe("displayCell", () => {
  it("shows cells as text, and empty cells as null", () => {
    expect(displayCell(null)).toBeNull();
    expect(displayCell("")).toBe("");
    expect(displayCell(1.5)).toBe("1.5");
    expect(displayCell(new Date(Date.UTC(2024, 1, 29, 8, 5)))).toBe("2024-02-29 08:05:00");
  });
});
