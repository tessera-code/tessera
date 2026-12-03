import type { CsvOptions } from "../../shared/ipc";

/**
 * CSV as RFC 4180 describes it: CRLF line endings, and a value in double
 * quotes when it holds the delimiter, a quote, a line break, or leading or
 * trailing spaces (quotes inside are doubled).
 *
 * NULL becomes `nullText` (empty by default). A real value that would read
 * the same is quoted, so the two stay apart: with the default, an empty
 * string is written `""` and NULL as nothing, as PostgreSQL's COPY does.
 * Objects and arrays (JSON columns, documents) are written as JSON.
 */
export function csvLine(values: readonly unknown[], options: Pick<CsvOptions, "delimiter" | "nullText">): string {
  let line = "";
  for (let i = 0; i < values.length; i++) {
    if (i > 0) line += options.delimiter;
    const value = values[i];
    if (value === null || value === undefined) {
      line += options.nullText;
      continue;
    }
    const text = formatValue(value);
    line += needsQuotes(text, options) ? `"${text.replaceAll('"', '""')}"` : text;
  }
  return `${line}\r\n`;
}

/** A non-null value as CSV text, before quoting. */
export function formatValue(value: unknown): string {
  switch (typeof value) {
    case "string":
      return value;
    case "number":
    case "boolean":
    case "bigint":
      return String(value);
    default:
      return JSON.stringify(value) ?? String(value);
  }
}

function needsQuotes(text: string, { delimiter, nullText }: Pick<CsvOptions, "delimiter" | "nullText">): boolean {
  if (text === nullText) return true;
  if (text.includes(delimiter) || text.includes('"') || text.includes("\n") || text.includes("\r")) return true;
  const first = text.charCodeAt(0);
  const last = text.charCodeAt(text.length - 1);
  return first === 32 || first === 9 || last === 32 || last === 9;
}

/** What goes before the first line: a byte order mark, for the encodings that use one. */
export function preamble(encoding: CsvOptions["encoding"]): Buffer {
  if (encoding === "utf8-bom") return Buffer.from([0xef, 0xbb, 0xbf]);
  if (encoding === "utf16le") return Buffer.from([0xff, 0xfe]);
  return Buffer.alloc(0);
}

/** `text` in `encoding`. Latin-1 can't hold every character; the others become "?". */
export function encode(text: string, encoding: CsvOptions["encoding"]): Buffer {
  switch (encoding) {
    case "utf8":
    case "utf8-bom":
      return Buffer.from(text, "utf8");
    case "utf16le":
      return Buffer.from(text, "utf16le");
    case "latin1":
      // Node's latin1 keeps only each character's low byte, which would turn "€" into "¬".
      // eslint-disable-next-line no-control-regex
      return Buffer.from(text.replace(/[^\u0000-\u00ff]/gu, "?"), "latin1");
  }
}

/** Why `options` can't be used, or undefined when they can. */
export function checkCsvOptions(options: CsvOptions): string | undefined {
  const { delimiter, nullText } = options;
  if (nullText.includes(delimiter)) return "The text for NULL can't contain the delimiter.";
  if (/["\r\n]/.test(nullText)) return "The text for NULL can't contain quotes or line breaks.";
  if (nullText !== nullText.trim()) return "The text for NULL can't start or end with a space.";
  return undefined;
}
