import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CancelledError, type FieldInfo, type RecordBatch } from "@tessera/core";
import type { CsvOptions } from "../../shared/ipc";
import ExcelJS from "exceljs";
import { jsonFormat } from "./formats";
import { cellValue, sheetName, writeCsv, writeText, writeXlsx, XLSX_MAX_CELL } from "./write-file";

const options: CsvOptions = {
  delimiter: ",",
  header: true,
  encoding: "utf8",
  nullText: "",
};
const field = (name: string): FieldInfo => ({
  name,
  type: "text",
  nullable: true,
  isPrimaryKey: false,
});

async function* from(...batches: RecordBatch[]): AsyncGenerator<RecordBatch> {
  for (const b of batches) yield b;
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tessera-csv-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("writeCsv", () => {
  it("writes a header and every batch", async () => {
    const path = join(dir, "out.csv");
    const fields = [field("id"), field("name")];
    const result = await writeCsv(
      from(
        { fields, records: [{ id: 1, name: "Ada" }] },
        {
          fields,
          records: [
            { id: 2, name: null },
            { id: 3, name: "Grace, R." },
          ],
        },
      ),
      path,
      options,
    );
    expect(await readFile(path, "utf8")).toBe('id,name\r\n1,Ada\r\n2,\r\n3,"Grace, R."\r\n');
    expect(result).toEqual({
      rows: 3,
      bytes: (await stat(path)).size,
      skippedFields: [],
    });
  });

  it("leaves out the header when asked, and adds a byte order mark", async () => {
    const path = join(dir, "out.csv");
    await writeCsv(from({ fields: [field("a")], records: [{ a: "é" }] }), path, { ...options, header: false, encoding: "utf8-bom" });
    expect([...(await readFile(path))]).toEqual([0xef, 0xbb, 0xbf, ...Buffer.from("é\r\n")]);
  });

  it("writes just the header for an empty result", async () => {
    const path = join(dir, "out.csv");
    expect((await writeCsv(from({ fields: [field("a"), field("b")], records: [] }), path, options)).rows).toBe(0);
    expect(await readFile(path, "utf8")).toBe("a,b\r\n");
  });

  it("keeps the first batch's columns, and lists fields that only showed up later", async () => {
    const path = join(dir, "out.csv");
    const result = await writeCsv(
      from({ fields: [field("_id"), field("name")], records: [{ _id: 1, name: "x" }] }, { fields: [field("_id"), field("late")], records: [{ _id: 2, late: true }] }),
      path,
      options,
    );
    expect(await readFile(path, "utf8")).toBe("_id,name\r\n1,x\r\n2,\r\n");
    expect(result.skippedFields).toEqual(["late"]);
  });

  it("keeps the file that was there when cancelled, and leaves no partial file", async () => {
    const path = join(dir, "out.csv");
    await writeFile(path, "before");
    const controller = new AbortController();
    async function* endless(): AsyncGenerator<RecordBatch> {
      for (let i = 0; ; i++) {
        if (i === 3) controller.abort();
        yield { fields: [field("i")], records: [{ i }] };
      }
    }
    await expect(writeCsv(endless(), path, options, { signal: controller.signal })).rejects.toBeInstanceOf(CancelledError);
    expect(await readFile(path, "utf8")).toBe("before");
    expect(await readdir(dir)).toEqual(["out.csv"]);
  });

  it("removes the partial file when the source fails", async () => {
    const path = join(dir, "out.csv");
    async function* failing(): AsyncGenerator<RecordBatch> {
      yield { fields: [field("i")], records: [{ i: 1 }] };
      throw new Error("connection lost");
    }
    await expect(writeCsv(failing(), path, options)).rejects.toThrow("connection lost");
    expect(await readdir(dir)).toEqual([]);
  });

  it("says when the folder can't be written to", async () => {
    await expect(writeCsv(from(), join(dir, "missing", "out.csv"), options)).rejects.toMatchObject({ code: "permission-denied" });
  });

  it("exports a million rows with flat memory use", { timeout: 60_000 }, async () => {
    const path = join(dir, "big.csv");
    const fields = [field("id"), field("name"), field("amount"), field("note")];
    const total = 1_000_000;
    // Generated as they're read, like a database cursor: nothing holds all the rows.
    async function* rows(): AsyncGenerator<RecordBatch> {
      for (let start = 0; start < total; start += 1000) {
        const records = [];
        for (let id = start; id < start + 1000; id++)
          records.push({
            id,
            name: `customer ${id}`,
            amount: id * 1.25,
            note: id % 7 === 0 ? null : "a, b",
          });
        yield { fields, records };
      }
    }
    // Measure what stays reachable, not garbage waiting to be collected.
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const heap = () => {
      gc();
      return process.memoryUsage().heapUsed;
    };
    const baseline = heap();
    let peak = baseline;
    let batches = 0;
    const result = await writeCsv(rows(), path, options, {
      onProgress: () => void (++batches % 100 === 0 && (peak = Math.max(peak, heap()))),
    });
    expect(result.rows).toBe(total);
    const size = (await stat(path)).size;
    expect(result.bytes).toBe(size);
    // The file is ~40 MB; holding it, or the rows, in memory would take far more than this.
    expect(peak - baseline).toBeLessThan(8 * 1024 * 1024);
    const text = await readFile(path, "utf8");
    expect(text.split("\r\n")).toHaveLength(total + 2);
    expect(text.endsWith('999998,customer 999998,1249997.5,"a, b"\r\n999999,customer 999999,1249998.75,\r\n')).toBe(true);
  });
});

describe("writeText", () => {
  it("writes JSON, keeping fields that only some records have", async () => {
    const path = join(dir, "out.json");
    const result = await writeText(from({ fields: [field("a")], records: [{ a: 1 }] }, { fields: [field("a"), field("b")], records: [{ a: 2, b: "x" }] }), path, jsonFormat({ style: "array" }));
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual([{ a: 1 }, { a: 2, b: "x" }]);
    expect(result.skippedFields).toEqual([]);
  });
});

describe("writeXlsx", () => {
  async function readBack(path: string) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(path);
    return workbook.worksheets.map((sheet) => ({
      name: sheet.name,
      rows: sheet.getSheetValues().slice(1).map((row) => (Array.isArray(row) ? row.slice(1) : row)),
    }));
  }

  it("writes a header and typed cells", async () => {
    const path = join(dir, "out.xlsx");
    const fields = [field("id"), field("name"), field("ok"), field("doc")];
    const result = await writeXlsx(
      from({ fields, records: [{ id: 1, name: "Ada", ok: true, doc: { a: 1 } }, { id: 2.5, name: null, ok: false, doc: null }] }),
      path,
      { header: true, sheetName: "people" },
    );
    expect(result).toMatchObject({ rows: 2, skippedFields: [] });
    expect(result.bytes).toBe((await stat(path)).size);
    expect(await readBack(path)).toEqual([
      {
        name: "people",
        rows: [
          ["id", "name", "ok", "doc"],
          [1, "Ada", true, '{"a":1}'],
          [2.5, undefined, false],
        ],
      },
    ]);
  });

  it("goes on to more sheets when one is full, repeating the header", async () => {
    const path = join(dir, "out.xlsx");
    const fields = [field("n")];
    await writeXlsx(from({ fields, records: [1, 2, 3, 4, 5].map((n) => ({ n })) }), path, { header: true, sheetName: "nums", maxRowsPerSheet: 3 });
    expect(await readBack(path)).toEqual([
      { name: "nums", rows: [["n"], [1], [2]] },
      { name: "nums (2)", rows: [["n"], [3], [4]] },
      { name: "nums (3)", rows: [["n"], [5]] },
    ]);
  });

  it("writes an empty sheet for no rows, and leaves no file when cancelled", async () => {
    const path = join(dir, "empty.xlsx");
    expect((await writeXlsx(from(), path, { header: false, sheetName: "x" })).rows).toBe(0);
    expect((await readBack(path))[0]?.name).toBe("x");

    const controller = new AbortController();
    async function* endless(): AsyncGenerator<RecordBatch> {
      for (let i = 0; ; i++) {
        if (i === 3) controller.abort();
        yield { fields: [field("n")], records: [{ n: i }] };
      }
    }
    await expect(writeXlsx(endless(), join(dir, "c.xlsx"), { header: true, sheetName: "c" }, { signal: controller.signal })).rejects.toBeInstanceOf(CancelledError);
    expect((await readdir(dir)).sort()).toEqual(["empty.xlsx"]);
  });

  it("makes valid sheet names and cuts text a cell can't hold", () => {
    expect(sheetName("a/b:c[1]")).toBe("a_b_c_1_");
    expect(sheetName("x".repeat(40), " (2)")).toHaveLength(31);
    expect(sheetName("")).toBe("Export");
    expect((cellValue("y".repeat(XLSX_MAX_CELL + 5)) as string).length).toBe(XLSX_MAX_CELL);
    expect(cellValue(Number.NaN)).toBeNull();
  });
});
