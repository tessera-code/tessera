import { createReadStream, type ReadStream } from "node:fs";
import { TesseraError, throwIfCancelled } from "@tessera/core";
import type { ImportFileOptions, ImportFormat } from "../../shared/ipc";
import { CsvParser, detectDelimiter } from "./csv-parser";
import { JsonRecordParser } from "./json-parser";
import type { Cell } from "./values";
import { openXlsx } from "./xlsx-reader";

/** A row as read: cells in order (CSV and Excel), or a JSON object. */
export type RawRow = Cell[] | Record<string, unknown>;

export interface OpenedFile {
  rows: AsyncGenerator<RawRow>;
  /**
   * How far through the file reading is: bytes read out of a total. For a
   * workbook, compressed bytes of the parts it reads, not of the whole file.
   */
  progress(): { bytes: number; total: number };
  /** What was used to read it: the separator found in a CSV file, the sheet read in a workbook. */
  resolved(): { delimiter?: string; sheet?: string; sheets?: string[] };
}

/** The format a file's extension says it is. Throws for files Tessera can't import. */
export function formatOf(fileName: string): ImportFormat {
  const ext = /\.([^.\\/]+)$/.exec(fileName)?.[1]?.toLowerCase();
  switch (ext) {
    case "csv":
    case "tsv":
    case "txt":
      return "csv";
    case "xlsx":
    case "xlsm":
      return "xlsx";
    case "json":
    case "jsonl":
    case "ndjson":
      return "json";
    case "xls":
      throw new TesseraError("unsupported", "Tessera reads Excel workbooks saved as .xlsx, not the older .xls format. Open the file in Excel and save it as .xlsx.");
    default:
      throw new TesseraError("unsupported", "Tessera can import CSV (.csv, .tsv, .txt), Excel (.xlsx) and JSON (.json, .jsonl) files.");
  }
}

/** Opens `path` to read its rows. Breaking off the iteration closes the file. */
export function openFile(path: string, format: ImportFormat, size: number, options: ImportFileOptions, signal?: AbortSignal): OpenedFile {
  const resolved: { delimiter?: string; sheet?: string; sheets?: string[] } = {};
  if (format === "xlsx") {
    const progress = { bytes: () => 0, total: size };
    const rows = xlsxRows(path, options, resolved, progress, signal);
    return { rows, progress: () => ({ bytes: progress.bytes(), total: progress.total }), resolved: () => resolved };
  }
  const stream = createReadStream(path, { highWaterMark: 256 * 1024 });
  const rows = textRows(stream, format, options, resolved, signal);
  return { rows, progress: () => ({ bytes: stream.bytesRead, total: size }), resolved: () => resolved };
}

async function* textRows(
  stream: ReadStream,
  format: "csv" | "json",
  options: ImportFileOptions,
  resolved: { delimiter?: string },
  signal: AbortSignal | undefined,
): AsyncGenerator<RawRow> {
  try {
    let decoder: TextDecoder | undefined;
    let parser: CsvParser | JsonRecordParser | undefined;
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      throwIfCancelled(signal);
      if (!decoder) decoder = decoderFor(chunk);
      const text = decoder.decode(chunk, { stream: true });
      if (!parser) {
        if (format === "json") parser = new JsonRecordParser();
        else {
          resolved.delimiter = options.delimiter ?? detectDelimiter(text);
          parser = new CsvParser(resolved.delimiter);
        }
      }
      yield* parser.push(text);
    }
    if (!parser) {
      if (format === "json") throw new TesseraError("invalid-input", "The file is empty.");
      resolved.delimiter = options.delimiter ?? ",";
      return;
    }
    if (decoder) yield* parser.push(decoder.decode());
    yield* parser.end();
  } finally {
    stream.destroy();
  }
}

/**
 * A decoder for a text file, chosen from its first bytes: UTF-16 when it
 * starts with that byte-order mark, UTF-8 when the start is valid UTF-8
 * (the mark, if any, is dropped), and otherwise Windows-1252, the encoding
 * Excel uses for CSV files on Western-language Windows.
 */
export function decoderFor(start: Uint8Array): TextDecoder {
  if (start[0] === 0xff && start[1] === 0xfe) return new TextDecoder("utf-16le");
  if (start[0] === 0xfe && start[1] === 0xff) return new TextDecoder("utf-16be");
  try {
    // A character cut off at the end of the chunk is fine: only invalid bytes throw.
    new TextDecoder("utf-8", { fatal: true }).decode(start, { stream: true });
    return new TextDecoder("utf-8");
  } catch {
    return new TextDecoder("windows-1252");
  }
}

async function* xlsxRows(
  path: string,
  options: ImportFileOptions,
  resolved: { sheet?: string; sheets?: string[] },
  progress: { bytes: () => number; total: number },
  signal: AbortSignal | undefined,
): AsyncGenerator<RawRow> {
  const workbook = await openXlsx(path, options.sheet, signal);
  resolved.sheet = workbook.sheet;
  resolved.sheets = workbook.sheets;
  progress.bytes = workbook.bytesRead;
  progress.total = workbook.totalBytes;
  yield* workbook.rows;
}
