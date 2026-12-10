import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { rename, stat, unlink } from "node:fs/promises";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import ExcelJS from "exceljs";
import { CancelledError, TesseraError, throwIfCancelled, type RecordBatch } from "@tessera/core";
import type { CsvOptions, XlsxOptions } from "../../shared/ipc";
import { encode, formatValue, preamble } from "./csv";
import { csvFormat, type TextFormat } from "./formats";

export interface WriteOptions {
  signal?: AbortSignal | undefined;
  /** Called after each batch is written. */
  onProgress?: ((rows: number, bytes: number) => void) | undefined;
}

export interface WriteResult {
  rows: number;
  bytes: number;
  skippedFields: string[];
}

/**
 * Exports are written next to their destination under a temporary name and
 * renamed when complete. On failure or cancellation the temporary file is
 * removed, and a file already at the destination is left as it was.
 */
async function writeAtomically<T>(path: string, signal: AbortSignal | undefined, write: (temp: string) => Promise<T>): Promise<T> {
  throwIfCancelled(signal);
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString("hex")}.part`);
  try {
    const result = await write(temp);
    throwIfCancelled(signal);
    await rename(temp, path);
    return result;
  } catch (err) {
    await unlink(temp).catch(() => undefined);
    if (err instanceof TesseraError) throw err;
    if (signal?.aborted) throw new CancelledError();
    if (isFileError(err)) throw fileError(err, path);
    throw err;
  }
}

/**
 * Writes `batches` to `path` as text in `format`. Only one batch is held at a
 * time, and each waits until the disk has taken the one before, so memory use
 * stays flat however many rows there are.
 *
 * Formats with fixed columns use those of the first batch. Fields that only
 * appear later, in schemaless stores, are listed in `skippedFields`.
 */
export function writeText(batches: AsyncIterable<RecordBatch>, path: string, format: TextFormat, { signal, onProgress }: WriteOptions = {}): Promise<WriteResult> {
  return writeAtomically(path, signal, async (temp) => {
    // (declared here so the catch below can close it)
    // A write can fail while no one is waiting on the stream (e.g. the disk fills up between batches).
    let failure: Error | undefined;
    const out: WriteStream = createWriteStream(temp, { flags: "wx" });
    out.on("error", (err) => (failure ??= err));
    try {
      await once(out, "open");
      let rows = 0;
      let bytes = 0;
      const skipped = new Set<string>();
      const write = async (text: string, first = false) => {
        const chunk = first ? Buffer.concat([preamble(format.encoding), encode(text, format.encoding)]) : encode(text, format.encoding);
        bytes += chunk.length;
        if (failure) throw failure;
        if (!out.write(chunk)) await once(out, "drain");
      };
      let columns: string[] | undefined;
      let named: Set<string> | undefined;
      for await (const batch of batches) {
        throwIfCancelled(signal);
        if (!columns) {
          columns = batch.fields.map((f) => f.name);
          named = new Set(columns);
          await write(format.head(columns), true);
        }
        if (format.fixedColumns) for (const f of batch.fields) if (!named!.has(f.name)) skipped.add(f.name);
        await write(format.rows(columns, batch.records, rows));
        rows += batch.records.length;
        onProgress?.(rows, bytes);
      }
      if (!columns) await write(format.head([]), true);
      await write(format.tail(rows));
      throwIfCancelled(signal);
      out.end();
      await once(out, "finish");
      return { rows, bytes, skippedFields: [...skipped] };
    } catch (err) {
      out.destroy();
      throw err;
    }
  });
}

/** CSV: see `writeText`. */
export function writeCsv(batches: AsyncIterable<RecordBatch>, path: string, options: CsvOptions, writeOptions: WriteOptions = {}): Promise<WriteResult> {
  return writeText(batches, path, csvFormat(options), writeOptions);
}

/** Excel's limits: rows in a sheet (the header included), and characters in a cell. */
export const XLSX_MAX_ROWS = 1_048_576;
export const XLSX_MAX_CELL = 32_767;

/**
 * Writes `batches` to `path` as an Excel workbook, streaming: rows go to
 * the file as they arrive. Numbers and booleans keep their type; text longer
 * than a cell holds is cut short. When there are more rows than a sheet
 * holds, the rest go on further sheets ("Orders (2)", …), each with the
 * header again.
 */
export function writeXlsx(
  batches: AsyncIterable<RecordBatch>,
  path: string,
  options: XlsxOptions & { sheetName: string; maxRowsPerSheet?: number },
  { signal, onProgress }: WriteOptions = {},
): Promise<WriteResult> {
  const perSheet = options.maxRowsPerSheet ?? XLSX_MAX_ROWS;
  const baseName = sheetName(options.sheetName);
  return writeAtomically(path, signal, async (temp) => {
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: temp, useStyles: true, useSharedStrings: false });
    let sheet: ExcelJS.Worksheet | undefined;
    let sheets = 0;
    let inSheet = 0;
    let rows = 0;
    let columns: string[] | undefined;
    let named: Set<string> | undefined;
    const skipped = new Set<string>();
    const newSheet = async () => {
      if (sheet) await sheet.commit();
      sheets++;
      const name = sheets === 1 ? baseName : sheetName(options.sheetName, ` (${sheets})`);
      sheet = workbook.addWorksheet(name, options.header ? { views: [{ state: "frozen", ySplit: 1 }] } : {});
      inSheet = 0;
      if (options.header && columns && columns.length > 0) {
        const header = sheet.addRow(columns);
        header.font = { bold: true };
        header.commit();
        inSheet = 1;
      }
    };
    try {
      for await (const batch of batches) {
        throwIfCancelled(signal);
        if (!columns) {
          columns = batch.fields.map((f) => f.name);
          named = new Set(columns);
          await newSheet();
        }
        for (const f of batch.fields) if (!named!.has(f.name)) skipped.add(f.name);
        for (const record of batch.records) {
          if (inSheet >= perSheet) await newSheet();
          sheet!.addRow(columns.map((c) => cellValue(record[c]))).commit();
          inSheet++;
        }
        rows += batch.records.length;
        onProgress?.(rows, 0);
      }
      if (!columns) {
        columns = [];
        await newSheet();
      }
      throwIfCancelled(signal);
      await sheet!.commit();
      await workbook.commit();
    } catch (err) {
      // Let the writer finish with the temporary file, so it can be removed.
      await workbook.commit().catch(() => undefined);
      throw err;
    }
    return { rows, bytes: (await stat(temp)).size, skippedFields: [...skipped] };
  });
}

/** A value as an Excel cell: numbers and booleans as they are, everything else as text. */
export function cellValue(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  const text = formatValue(value);
  return text.length > XLSX_MAX_CELL ? `${text.slice(0, XLSX_MAX_CELL - 1)}…` : text;
}

/** A sheet name Excel accepts: at most 31 characters, none of []:*?/\ . */
export function sheetName(name: string, suffix = ""): string {
  const clean = name.replace(/[[\]:*?/\\]/g, "_").replace(/^'+|'+$/g, "").trim() || "Export";
  return `${clean.slice(0, 31 - suffix.length)}${suffix}`;
}

function isFileError(err: unknown): err is NodeJS.ErrnoException {
  return typeof (err as NodeJS.ErrnoException | undefined)?.code === "string" && typeof (err as NodeJS.ErrnoException).syscall === "string";
}

function fileError(err: unknown, path: string): TesseraError {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const message =
    code === "ENOSPC"
      ? `There isn't enough disk space to save ${path}.`
      : code === "EBUSY" || code === "EPERM"
        ? `Couldn't save ${path}. If it's open in another program, close it and try again.`
        : code === "EACCES" || code === "EROFS"
          ? `Tessera isn't allowed to save files in ${dirname(path)}.`
          : `Couldn't save ${path}.`;
  return new TesseraError(code === "ENOSPC" ? "internal" : "permission-denied", message, { detail: (err as Error).message, cause: err });
}
