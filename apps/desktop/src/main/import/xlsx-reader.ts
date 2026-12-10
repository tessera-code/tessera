import type { Readable } from "node:stream";
import { SaxesParser, type SaxesTagPlain } from "saxes";
import { TesseraError, throwIfCancelled } from "@tessera/core";
import type { Cell } from "./values";
import { openZipEntry, readZipDirectory, type ZipEntry } from "./zip";

/**
 * Reads the rows of one sheet of an Excel workbook (.xlsx) as they stream
 * out of the file. An .xlsx file is a zip of XML files: the workbook lists
 * the sheets, the shared strings hold the text cells refer to, and the
 * styles say which numbers are dates.
 */
export interface XlsxRead {
  /** The workbook's sheets, in order. */
  sheets: string[];
  /** The sheet being read. */
  sheet: string;
  rows: AsyncGenerator<Cell[]>;
  /** Compressed bytes read so far, out of `totalBytes`. */
  bytesRead(): number;
  totalBytes: number;
}

/** Opens `sheet` (the first one when omitted) of the workbook at `path`. */
export async function openXlsx(path: string, sheet: string | undefined, signal?: AbortSignal): Promise<XlsxRead> {
  let entries: Map<string, ZipEntry>;
  try {
    entries = await readZipDirectory(path);
  } catch (err) {
    if (err instanceof TesseraError) throw err;
    throw new TesseraError("invalid-input", "Tessera couldn't read this file as an Excel workbook.", { detail: (err as Error).message, cause: err });
  }
  let read = 0;
  const onRead = (bytes: number) => (read += bytes);
  const entry = (name: string) => entries.get(name);
  const parse = async (name: string, handlers: XmlHandlers) => {
    const found = entry(name);
    if (found) await parseXml(await openZipEntry(path, found, onRead), handlers, signal);
  };

  const workbookEntry = entry("xl/workbook.xml");
  if (!workbookEntry) throw new TesseraError("invalid-input", "Tessera couldn't read this file as an Excel workbook: it has no workbook part.");
  const listed: { name: string; rel: string }[] = [];
  let date1904 = false;
  await parse("xl/workbook.xml", {
    open(tag) {
      if (tag.local === "sheet") {
        const rel = Object.entries(tag.attributes).find(([key]) => /(^|:)id$/.test(key))?.[1] ?? "";
        listed.push({ name: tag.attributes["name"] ?? "", rel });
      } else if (tag.local === "workbookPr") {
        date1904 = ["1", "true"].includes(tag.attributes["date1904"] ?? "");
      }
    },
  });
  const targets = new Map<string, string>();
  let sharedStringsPath = "xl/sharedStrings.xml";
  let stylesPath = "xl/styles.xml";
  await parse("xl/_rels/workbook.xml.rels", {
    open(tag) {
      if (tag.local !== "Relationship") return;
      const target = partPath(tag.attributes["Target"] ?? "");
      targets.set(tag.attributes["Id"] ?? "", target);
      const type = tag.attributes["Type"] ?? "";
      if (type.endsWith("/sharedStrings")) sharedStringsPath = target;
      if (type.endsWith("/styles")) stylesPath = target;
    },
  });

  const sheets = listed.map((s) => s.name);
  const chosen = sheet === undefined ? listed[0] : listed.find((s) => s.name === sheet);
  if (!chosen) {
    throw sheet === undefined
      ? new TesseraError("invalid-input", "The workbook has no sheets.")
      : new TesseraError("not-found", `The workbook has no sheet called "${sheet}".`);
  }
  const sheetEntry = entry(targets.get(chosen.rel) ?? "");
  if (!sheetEntry) throw new TesseraError("invalid-input", `Tessera couldn't find the sheet "${chosen.name}" in the workbook.`);

  const dateStyles = await readDateStyles((handlers) => parse(stylesPath, handlers));
  const strings = await readSharedStrings((handlers) => parse(sharedStringsPath, handlers));
  const totalBytes = read + sheetEntry.compressedSize;

  return {
    sheets,
    sheet: chosen.name,
    rows: sheetRows(await openZipEntry(path, sheetEntry, onRead), strings, dateStyles, date1904, signal),
    bytesRead: () => read,
    totalBytes,
  };
}

/** A part's path in the zip from a relationship's target, which is relative to xl/ unless it starts with /. */
function partPath(target: string): string {
  const path = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/");
}

interface Tag {
  /** The name without its namespace prefix. */
  local: string;
  attributes: Record<string, string>;
}

interface XmlHandlers {
  open?(tag: Tag): void;
  close?(local: string): void;
  text?(text: string): void;
}

function localName(name: string): string {
  return name.slice(name.indexOf(":") + 1);
}

function xmlParser(handlers: XmlHandlers): SaxesParser {
  const parser = new SaxesParser();
  if (handlers.open) {
    const open = handlers.open;
    parser.on("opentag", (tag: SaxesTagPlain) => open({ local: localName(tag.name), attributes: tag.attributes }));
  }
  if (handlers.close) {
    const close = handlers.close;
    parser.on("closetag", (tag: SaxesTagPlain) => close(localName(tag.name)));
  }
  if (handlers.text) {
    parser.on("text", handlers.text);
    parser.on("cdata", handlers.text);
  }
  return parser;
}

async function parseXml(stream: Readable, handlers: XmlHandlers, signal: AbortSignal | undefined): Promise<void> {
  const parser = xmlParser(handlers);
  const decoder = new TextDecoder();
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      throwIfCancelled(signal);
      parser.write(decoder.decode(chunk, { stream: true }));
    }
    parser.write(decoder.decode());
    parser.close();
  } catch (err) {
    throw badXml(err);
  } finally {
    stream.destroy();
  }
}

function badXml(err: unknown): unknown {
  if (err instanceof TesseraError) return err;
  return new TesseraError("invalid-input", "Tessera couldn't read this file as an Excel workbook: part of it is damaged.", {
    detail: (err as Error).message,
    cause: err,
  });
}

// Number formats Excel builds in that show dates and times.
const BUILT_IN_DATES = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

/** Whether a custom number format shows a date or time: one of d, m, y, h, s outside quotes and [brackets]. */
export function isDateFormat(code: string): boolean {
  const bare = code
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "");
  return /[dmyhs]/i.test(bare) && !/^general$/i.test(bare.trim());
}

/** The indexes of cell styles (the `s` of a cell) that show dates. */
async function readDateStyles(parse: (handlers: XmlHandlers) => Promise<void>): Promise<Set<number>> {
  const custom = new Map<number, string>();
  const formats: number[] = [];
  let inCellXfs = false;
  await parse({
    open(tag) {
      if (tag.local === "numFmt") custom.set(Number(tag.attributes["numFmtId"]), tag.attributes["formatCode"] ?? "");
      else if (tag.local === "cellXfs") inCellXfs = true;
      else if (tag.local === "xf" && inCellXfs) formats.push(Number(tag.attributes["numFmtId"] ?? 0));
    },
    close(local) {
      if (local === "cellXfs") inCellXfs = false;
    },
  });
  const dates = new Set<number>();
  formats.forEach((id, index) => {
    const code = custom.get(id);
    if (code !== undefined ? isDateFormat(code) : BUILT_IN_DATES.has(id)) dates.add(index);
  });
  return dates;
}

/** The workbook's shared strings, in order. Phonetic guides (rPh) aren't part of the text. */
async function readSharedStrings(parse: (handlers: XmlHandlers) => Promise<void>): Promise<string[]> {
  const strings: string[] = [];
  let text = "";
  let inText = false;
  let phonetic = 0;
  await parse({
    open(tag) {
      if (tag.local === "si") text = "";
      else if (tag.local === "t") inText = true;
      else if (tag.local === "rPh") phonetic++;
    },
    close(local) {
      if (local === "si") strings.push(text);
      else if (local === "t") inText = false;
      else if (local === "rPh") phonetic--;
    },
    text(value) {
      if (inText && phonetic === 0) text += value;
    },
  });
  return strings;
}

/** The column index of a cell reference such as "C7" (2), or undefined without one. */
export function columnIndex(ref: string | undefined): number | undefined {
  const letters = ref ? /^[A-Z]+/i.exec(ref)?.[0] : undefined;
  if (!letters) return undefined;
  let index = 0;
  for (const letter of letters.toUpperCase()) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

const DAY_MS = 86_400_000;
const EPOCH_1899_12_30 = Date.UTC(1899, 11, 30);

/**
 * An Excel date serial number as a Date, its wall time read as UTC. Excel
 * counts 1900 as a leap year, so serials before 1 March 1900 are one day
 * off (Excel has no earlier dates; other tools write them as negative
 * serials, read here as plain days before 1900); the 1904 system counts
 * from 1 January 1904.
 */
export function excelDate(serial: number, date1904: boolean): Date {
  const days = date1904 ? serial + 1462 : serial >= 1 && serial < 60 ? serial + 1 : serial;
  let ms = EPOCH_1899_12_30 + Math.round(days * DAY_MS);
  // Times are stored as fractions of a day, so they come back a millisecond off whole seconds.
  const second = Math.round(ms / 1000) * 1000;
  if (Math.abs(ms - second) <= 1) ms = second;
  return new Date(ms);
}

async function* sheetRows(stream: Readable, strings: string[], dateStyles: Set<number>, date1904: boolean, signal: AbortSignal | undefined): AsyncGenerator<Cell[]> {
  const ready: Cell[][] = [];
  let row: Cell[] = [];
  let next = 0;
  let cell: { index: number; type: string; style: number } | undefined;
  let value = "";
  let inValue = false;
  let inInline = false;
  let phonetic = 0;

  const parser = xmlParser({
    open(tag) {
      switch (tag.local) {
        case "row":
          row = [];
          next = 0;
          break;
        case "c":
          cell = { index: columnIndex(tag.attributes["r"]) ?? next, type: tag.attributes["t"] ?? "n", style: Number(tag.attributes["s"] ?? 0) };
          value = "";
          break;
        case "v":
          inValue = true;
          break;
        case "t":
          // Inline strings (<is><t>) only; <t> elsewhere in a cell is phonetic or formula text.
          if (cell?.type === "inlineStr") inInline = true;
          break;
        case "rPh":
          phonetic++;
          break;
      }
    },
    close(local) {
      switch (local) {
        case "v":
          inValue = false;
          break;
        case "t":
          inInline = false;
          break;
        case "rPh":
          phonetic--;
          break;
        case "c":
          if (cell) {
            row[cell.index] = cellValue(cell.type, cell.style, value);
            next = cell.index + 1;
            cell = undefined;
          }
          break;
        case "row":
          ready.push(Array.from(row, (c) => c ?? null));
          break;
      }
    },
    text(text) {
      if (inValue || (inInline && phonetic === 0)) value += text;
    },
  });

  function cellValue(type: string, style: number, text: string): Cell {
    switch (type) {
      case "s":
        return strings[Number(text)] ?? null;
      case "str":
      case "inlineStr":
        return text;
      case "b":
        return text === "1";
      case "e":
        return text || null;
      case "d": {
        const date = new Date(text.endsWith("Z") || /[+-]\d\d:\d\d$/.test(text) ? text : `${text}Z`);
        return Number.isNaN(date.getTime()) ? text : date;
      }
      default: {
        if (text === "") return null;
        const n = Number(text);
        if (Number.isNaN(n)) return text;
        return dateStyles.has(style) ? excelDate(n, date1904) : n;
      }
    }
  }

  const decoder = new TextDecoder();
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      throwIfCancelled(signal);
      try {
        parser.write(decoder.decode(chunk, { stream: true }));
      } catch (err) {
        throw badXml(err);
      }
      yield* ready.splice(0);
    }
    try {
      parser.write(decoder.decode());
      parser.close();
    } catch (err) {
      throw badXml(err);
    }
    yield* ready.splice(0);
  } finally {
    stream.destroy();
  }
}
