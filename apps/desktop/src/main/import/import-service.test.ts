import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { TesseraError, type DataRecord, type NewColumn, type ObjectRef } from "@tessera/core";
import type { ImportPreview, ImportProgress, ImportRequest } from "../../shared/ipc";
import { columnNames, ImportService, type ImportServiceOptions } from "./import-service";
import { decoderFor, formatOf } from "./read-file";

const CONNECTION = "11111111-1111-4111-8111-111111111111";
const REQUEST = "22222222-2222-4222-8222-222222222222";
const SCHEMA: ObjectRef = { path: ["db", "public"], kind: "schema" };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tessera-import-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A fake session manager that records what the import did. */
function fakeSessions(failOnInsert?: (records: DataRecord[], call: number) => Error | undefined, licensed = true) {
  const inserted: DataRecord[][] = [];
  const created: { parent: ObjectRef; name: string; columns: NewColumn[] }[] = [];
  return {
    inserted,
    created,
    sessions: {
      async requirePaid(_connectionId: string, what: string) {
        if (!licensed) throw new TesseraError("licence-required", `${what} on remote databases needs a Tessera licence.`);
      },
      async insert(_connectionId: string, _target: ObjectRef, records: DataRecord[]) {
        const failure = failOnInsert?.(records, inserted.length);
        if (failure) throw failure;
        inserted.push(records);
        return { affected: records.length };
      },
      async createTable(_connectionId: string, parent: ObjectRef, name: string, columns: NewColumn[]) {
        created.push({ parent, name, columns });
        return { path: [...parent.path, name], kind: "table" as const };
      },
    } satisfies ImportServiceOptions["sessions"],
  };
}

async function service(file: string, content: string | Buffer, extra: Partial<ImportServiceOptions> & { sessions?: ImportServiceOptions["sessions"] } = {}) {
  const path = join(dir, file);
  await writeFile(path, content);
  const progress: ImportProgress[] = [];
  const imports = new ImportService({
    sessions: fakeSessions().sessions,
    chooseFile: async () => path,
    progress: (p) => progress.push(p),
    progressIntervalMs: 0,
    ...extra,
  });
  const preview = (await imports.choose())!;
  return { imports, preview, progress };
}

function request(preview: ImportPreview, rest: Partial<ImportRequest> = {}): ImportRequest {
  return {
    requestId: REQUEST,
    connectionId: CONNECTION,
    fileId: preview.fileId,
    options: preview.options,
    destination: { kind: "new", parent: SCHEMA, name: "people" },
    columns: preview.columns.map((c, i) => ({ source: i, target: c.name, kind: c.kind, type: c.kind })),
    ...rest,
  };
}

describe("ImportService previews", () => {
  it("reads a CSV file's header, separator and the kind of each column", async () => {
    const { preview } = await service("people.csv", "id;name;born;score;ok\n1;Ada;1815-12-10;2,5;true\n2;;1912-06-23;3;false\n");
    expect(preview).toMatchObject({
      fileName: "people.csv",
      format: "csv",
      options: { header: true, delimiter: ";" },
      columns: [
        { name: "id", kind: "integer" },
        { name: "name", kind: "text" },
        { name: "born", kind: "date" },
        { name: "score", kind: "text" },
        { name: "ok", kind: "boolean" },
      ],
      rows: [
        ["1", "Ada", "1815-12-10", "2,5", "true"],
        ["2", "", "1912-06-23", "3", "false"],
      ],
      sampled: 2,
      complete: true,
    });
  });

  it("names columns itself when there's no header row, and says when it read only part of the file", async () => {
    const path = join(dir, "n.csv");
    await writeFile(path, "1,2\n3,4,5\n6,7\n");
    const imports = new ImportService({ sessions: fakeSessions().sessions, chooseFile: async () => path, progress: () => undefined, sampleRows: 2 });
    const first = (await imports.choose())!;
    const preview = await imports.preview(first.fileId, { header: false });
    expect(preview.columns.map((c) => c.name)).toEqual(["column_1", "column_2", "column_3"]);
    expect(preview.rows).toEqual([
      ["1", "2", null],
      ["3", "4", "5"],
    ]);
    expect(preview).toMatchObject({ sampled: 2, complete: false });
  });

  it("lists a workbook's sheets and reads the one chosen, with real dates and numbers", async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Notes").addRow(["nothing here"]);
    const sheet = workbook.addWorksheet("People");
    sheet.addRow(["name", "born", "score"]);
    sheet.addRow(["Ada", new Date(Date.UTC(1815, 11, 10)), 2.5]);
    sheet.addRow([{ richText: [{ text: "Al" }, { text: "an" }] }, new Date(Date.UTC(1912, 5, 23, 8, 30)), { formula: "1+2", result: 3 }]);
    const path = join(dir, "book.xlsx");
    await workbook.xlsx.writeFile(path);
    const imports = new ImportService({ sessions: fakeSessions().sessions, chooseFile: async () => path, progress: () => undefined });
    const first = (await imports.choose())!;
    expect(first).toMatchObject({ format: "xlsx", sheets: ["Notes", "People"], options: { header: true, sheet: "Notes" } });

    const people = await imports.preview(first.fileId, { header: true, sheet: "People" });
    expect(people.columns).toEqual([
      { name: "name", kind: "text" },
      { name: "born", kind: "datetime" },
      { name: "score", kind: "number" },
    ]);
    expect(people.rows).toEqual([
      ["Ada", "1815-12-10", "2.5"],
      ["Alan", "1912-06-23 08:30:00", "3"],
    ]);
    await expect(imports.preview(first.fileId, { header: true, sheet: "Missing" })).rejects.toThrow('The workbook has no sheet called "Missing".');
  });

  it("finds every field of JSON records, in the order they first appear", async () => {
    const { preview } = await service("p.json", '[{"id": 1, "name": "Ada"}, {"id": 2, "tags": ["x"]}]');
    expect(preview.columns).toEqual([
      { name: "id", kind: "integer" },
      { name: "name", kind: "text" },
      { name: "tags", kind: "text" },
    ]);
    expect(preview.rows).toEqual([
      ["1", "Ada", null],
      ["2", null, '["x"]'],
    ]);
  });

  it("refuses an empty file, and files it can't read", async () => {
    await expect(service("e.csv", "")).rejects.toThrow("the file has no columns");
    await expect(service("old.xls", "")).rejects.toThrow(/save it as \.xlsx/);
    await expect(service("bad.xlsx", "not a zip")).rejects.toThrow(/couldn't read this file as an Excel workbook/);
  });
});

describe("ImportService imports", () => {
  it("makes the new table, then inserts every row in batches, with values of each column's kind", async () => {
    const fake = fakeSessions();
    const rows = Array.from({ length: 5 }, (_, i) => `${i + 1},name ${i + 1},${i + 1}.5,2024-01-0${i + 1} 10:00`).join("\n");
    const { imports, preview, progress } = await service("p.csv", `id,name,score,at\n${rows}\n`, { sessions: fake.sessions });
    // 20,000 values per batch over 4 columns is 5,000 rows: all 5 rows go in one batch.
    const result = await imports.start(request(preview));
    expect(result).toMatchObject({ target: { path: ["db", "public", "people"], kind: "table" }, rows: 5, created: true });
    expect(fake.created).toEqual([
      {
        parent: SCHEMA,
        name: "people",
        columns: [
          { name: "id", type: "integer" },
          { name: "name", type: "text" },
          { name: "score", type: "number" },
          { name: "at", type: "datetime" },
        ],
      },
    ]);
    expect(fake.inserted).toHaveLength(1);
    expect(fake.inserted[0]![0]).toEqual({ id: 1, name: "name 1", score: 1.5, at: "2024-01-01 10:00:00" });
    expect(progress.at(-1)).toMatchObject({ requestId: REQUEST, rows: 5, totalBytes: preview.size, bytes: preview.size });
  });

  it("needs a licence on remote databases, and then touches nothing", async () => {
    const fake = fakeSessions(undefined, false);
    const { imports, preview } = await service("p.csv", "id\n1\n", { sessions: fake.sessions });
    await expect(imports.start(request(preview))).rejects.toThrow(/Importing files on remote databases needs a Tessera licence/);
    expect(fake.created).toEqual([]);
    expect(fake.inserted).toEqual([]);
  });

  it("imports chosen columns into an existing table, under their names there", async () => {
    const fake = fakeSessions();
    const { imports, preview } = await service("p.csv", "Name,Age,Notes\nAda,36,x\nAlan,41,y\n", { sessions: fake.sessions });
    const target: ObjectRef = { path: ["db", "public", "people"], kind: "table" };
    const result = await imports.start(
      request(preview, {
        destination: { kind: "existing", target },
        columns: [
          { source: 1, target: "age", kind: "integer" },
          { source: 0, target: "full_name", kind: "text" },
        ],
      }),
    );
    expect(result).toMatchObject({ target, rows: 2, created: false });
    expect(fake.created).toEqual([]);
    expect(fake.inserted).toEqual([
      [
        { age: 36, full_name: "Ada" },
        { age: 41, full_name: "Alan" },
      ],
    ]);
  });

  it("stops at a value that doesn't fit its column, after importing every row before it", async () => {
    const fake = fakeSessions();
    const { imports, preview } = await service("p.csv", "n\n1\n2\nthree\n4\n", { sessions: fake.sessions });
    expect(preview.columns[0]?.kind).toBe("text");
    const asNumbers = request(preview, { columns: [{ source: 0, target: "n", kind: "integer", type: "bigint" }] });
    await expect(imports.start(asNumbers)).rejects.toThrow('Row 3, column "n": "three" isn\'t a whole number. The table "people" was made, and the 2 rows before it were imported into it.');
    expect(fake.inserted.flat()).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("says which rows a failed batch held, and how many went in before it", async () => {
    const fake = fakeSessions((_, call) => (call === 1 ? new TesseraError("constraint-violation", "A row with id = 1 already exists.") : undefined));
    // One column: 20,000 values would be 20,000 rows, so batches hold the most there is, 5,000 rows.
    const lines = Array.from({ length: 12_000 }, (_, i) => String(i + 1)).join("\n");
    const { imports, preview } = await service("p.csv", `id\n${lines}\n`, { sessions: fake.sessions });
    const target: ObjectRef = { path: ["db", "public", "t"], kind: "table" };
    const failure = imports.start(request(preview, { destination: { kind: "existing", target } }));
    await expect(failure).rejects.toMatchObject({
      code: "constraint-violation",
      message: "Rows 5,001–10,000 couldn't be imported: A row with id = 1 already exists. The 5,000 rows before them were imported.",
    });
  });

  it("stops when cancelled, between batches", async () => {
    // The fake cancels the import from inside its second insert, once the service exists.
    const running: { imports?: ImportService } = {};
    const fake = fakeSessions((_, call) => {
      if (call === 1) running.imports!.cancel(REQUEST);
      return undefined;
    });
    const lines = Array.from({ length: 12_000 }, (_, i) => String(i)).join("\n");
    const started = await service("p.csv", `id\n${lines}\n`, { sessions: fake.sessions });
    running.imports = started.imports;
    await expect(started.imports.start(request(started.preview))).rejects.toMatchObject({ code: "cancelled" });
    expect(fake.inserted).toHaveLength(2);
    expect(started.progress.at(-1)?.rows).toBe(10_000);
  });

  it("imports only a file read the way it was last previewed", async () => {
    const { imports, preview } = await service("p.csv", "a,b\n1,2\n");
    await expect(imports.start(request(preview, { options: { header: false, delimiter: "," } }))).rejects.toThrow(/Preview it again/);
    await expect(imports.start(request(preview, { fileId: "33333333-3333-4333-8333-333333333333" }))).rejects.toThrow(/Choose the file again/);
    await expect(imports.start(request(preview, { columns: [{ source: 5, target: "x", kind: "text" }] }))).rejects.toThrow(/isn't in the file/);
    await expect(
      imports.start(
        request(preview, {
          columns: [
            { source: 0, target: "X", kind: "text" },
            { source: 1, target: "x", kind: "text" },
          ],
        }),
      ),
    ).rejects.toThrow('Two columns go into "x".');
  });

  it("imports JSON records by field name", async () => {
    const fake = fakeSessions();
    const { imports, preview } = await service("p.jsonl", '{"id": 1, "meta": {"a": 1}}\n{"id": 2}\n', { sessions: fake.sessions });
    await imports.start(request(preview));
    expect(fake.inserted).toEqual([
      [
        { id: 1, meta: '{"a":1}' },
        { id: 2, meta: null },
      ],
    ]);
  });

  it("reads a Windows-1252 CSV file as Excel writes them", async () => {
    const { preview } = await service("w.csv", Buffer.from([0x6e, 0x61, 0x6d, 0x65, 0x0a, 0x43, 0x61, 0x66, 0xe9, 0x0a]));
    expect(preview.rows).toEqual([["Café"]]);
  });
});

describe("columnNames", () => {
  it("names blank headers by position and tells repeated names apart", () => {
    expect(columnNames(["id", "", "Name", "name", " name  x "], 6)).toEqual(["id", "column_2", "Name", "name_2", "name x", "column_6"]);
  });
});

describe("formatOf and decoderFor", () => {
  it("knows formats by extension", () => {
    expect(["a.CSV", "a.tsv", "a.xlsx", "a.ndjson"].map(formatOf)).toEqual(["csv", "csv", "xlsx", "json"]);
    expect(() => formatOf("a.pdf")).toThrow(/can import CSV/);
  });

  it("decodes UTF-16 and UTF-8, dropping the byte-order mark", () => {
    expect(decoderFor(Uint8Array.from([0xff, 0xfe, 0x61, 0x00])).decode(Uint8Array.from([0xff, 0xfe, 0x61, 0x00]))).toBe("a");
    expect(decoderFor(Uint8Array.from([0xef, 0xbb, 0xbf, 0x61])).decode(Uint8Array.from([0xef, 0xbb, 0xbf, 0x61]))).toBe("a");
  });
});
