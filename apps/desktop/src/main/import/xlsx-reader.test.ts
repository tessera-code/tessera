import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { columnIndex, excelDate, isDateFormat, openXlsx } from "./xlsx-reader";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tessera-xlsx-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function rowsOf(path: string, sheet?: string) {
  const read = await openXlsx(path, sheet);
  const rows: unknown[][] = [];
  for await (const row of read.rows) rows.push(row);
  return { ...read, rows, bytes: read.bytesRead() };
}

describe("openXlsx", () => {
  // ExcelJS writes the sheets before the shared strings and the workbook part, as Excel
  // does with shared strings: reading must not depend on the order of the parts in the zip.
  async function sample(): Promise<string> {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Notes").addRow(["read me first"]);
    const people = workbook.addWorksheet("People");
    people.addRow(["name", "born", "score", "ok", "formula", "link"]);
    people.addRow(["Ada", new Date(Date.UTC(1815, 11, 10)), 2.5, true, { formula: "C2*2", result: 5 }, { text: "site", hyperlink: "https://example.com" }]);
    // A gap: the row below the header is left out, and so is column C in the last row.
    people.getCell("A4").value = { richText: [{ text: "Al" }, { font: { bold: true }, text: "an" }] };
    people.getCell("B4").value = new Date(Date.UTC(1912, 5, 23, 13, 45, 6));
    people.getCell("D4").value = false;
    people.getCell("E4").value = { formula: "NA()", result: { error: "#N/A" } };
    people.getCell("B5").value = 44000.25;
    people.getCell("B5").numFmt = "0.00";
    people.getCell("C5").value = 45000.5;
    people.getCell("C5").numFmt = 'dd/mm/yyyy "at" hh:mm';
    const path = join(dir, "book.xlsx");
    await workbook.xlsx.writeFile(path);
    return path;
  }

  it("lists the sheets and reads the first one by default", async () => {
    const read = await rowsOf(await sample());
    expect(read.sheets).toEqual(["Notes", "People"]);
    expect(read.sheet).toBe("Notes");
    expect(read.rows).toEqual([["read me first"]]);
  });

  it("reads text, numbers, dates, true/false, formula results, links and errors, leaving gaps empty", async () => {
    const read = await rowsOf(await sample(), "People");
    expect(read.rows).toEqual([
      ["name", "born", "score", "ok", "formula", "link"],
      ["Ada", new Date(Date.UTC(1815, 11, 10)), 2.5, true, 5, "site"],
      ["Alan", new Date(Date.UTC(1912, 5, 23, 13, 45, 6)), null, false, "#N/A"],
      [null, 44000.25, new Date(Date.UTC(2023, 2, 15, 12))],
    ]);
    expect(read.bytes).toBe(read.totalBytes);
  });

  it("reads the same rows every time (the parts' order in the zip doesn't matter)", async () => {
    const path = await sample();
    const first = await rowsOf(path, "People");
    for (let i = 0; i < 5; i++) expect((await rowsOf(path, "People")).rows).toEqual(first.rows);
  });

  it("refuses a sheet that isn't there, and files that aren't workbooks", async () => {
    await expect(openXlsx(await sample(), "Missing")).rejects.toThrow('The workbook has no sheet called "Missing".');
    const notZip = join(dir, "x.xlsx");
    await writeFile(notZip, "just some text that is not a zip file");
    await expect(openXlsx(notZip, undefined)).rejects.toThrow(/isn't a valid \.xlsx file/);
  });
});

describe("excelDate", () => {
  it("turns serial numbers into dates and times", () => {
    expect(excelDate(1, false)).toEqual(new Date(Date.UTC(1900, 0, 1)));
    expect(excelDate(59, false)).toEqual(new Date(Date.UTC(1900, 1, 28)));
    expect(excelDate(61, false)).toEqual(new Date(Date.UTC(1900, 2, 1)));
    expect(excelDate(45351, false)).toEqual(new Date(Date.UTC(2024, 1, 29)));
    // 13:45:06 is not exact as a fraction of a day.
    expect(excelDate(45351 + (13 * 3600 + 45 * 60 + 6) / 86400, false)).toEqual(new Date(Date.UTC(2024, 1, 29, 13, 45, 6)));
    expect(excelDate(0, true)).toEqual(new Date(Date.UTC(1904, 0, 1)));
  });
});

describe("isDateFormat", () => {
  it.each(["yyyy-mm-dd", "d/m/yy h:mm", "[$-409]mmmm d, yyyy", "hh:mm:ss", 'dd "de" mmmm'])("sees %j as a date", (code) => {
    expect(isDateFormat(code)).toBe(true);
  });

  it.each(["0.00", "#,##0", '0.0 "days"', "[Red]0.00", "General", "@", "0.00%"])("sees %j as no date", (code) => {
    expect(isDateFormat(code)).toBe(false);
  });
});

describe("columnIndex", () => {
  it("reads cell references", () => {
    expect(["A1", "C7", "Z2", "AA10", "XFD1"].map(columnIndex)).toEqual([0, 2, 25, 26, 16383]);
    expect(columnIndex(undefined)).toBeUndefined();
  });
});
