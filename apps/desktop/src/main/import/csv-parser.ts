import { TesseraError } from "@tessera/core";

/**
 * A streaming CSV parser (RFC 4180, leniently): fields may be quoted, a
 * quote inside a quoted field is doubled, and rows end with CRLF, LF or CR.
 * Blank lines are skipped. Feed it text with `push`, then call `end`.
 */
export class CsvParser {
  private field = "";
  private row: string[] = [];
  private quoted = false;
  /** Just after a quoted field's closing quote (a second quote means a literal one). */
  private afterQuote = false;
  private fieldStarted = false;
  private rowHadQuote = false;
  private lastWasCR = false;

  constructor(private readonly delimiter: string) {
    if (delimiter.length !== 1 || delimiter === '"' || delimiter === "\n" || delimiter === "\r") {
      throw new TesseraError("invalid-input", "The separator must be one character, other than a quote or a line break.");
    }
  }

  /** The rows completed by `text`. */
  push(text: string): string[][] {
    const rows: string[][] = [];
    const delimiter = this.delimiter;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (this.quoted) {
        if (c === '"') {
          this.field += text.slice(start, i);
          this.quoted = false;
          this.afterQuote = true;
          start = i + 1;
        }
        continue;
      }
      if (this.lastWasCR) {
        this.lastWasCR = false;
        if (c === "\n") {
          start = i + 1;
          continue;
        }
      }
      if (c === '"') {
        this.field += text.slice(start, i);
        if (this.afterQuote) this.field += '"';
        if (this.afterQuote || !this.fieldStarted) {
          this.quoted = true;
          this.afterQuote = false;
          this.fieldStarted = true;
          this.rowHadQuote = true;
          start = i + 1;
        } else {
          // A quote in the middle of an unquoted field is kept as it is.
          start = i;
        }
        continue;
      }
      if (c === delimiter || c === "\n" || c === "\r") {
        this.field += text.slice(start, i);
        this.endField();
        if (c !== delimiter) {
          this.endRow(rows);
          this.lastWasCR = c === "\r";
        }
        start = i + 1;
        continue;
      }
      // Text after a closing quote ("a"b) is kept, as spreadsheets do.
      this.afterQuote = false;
      this.fieldStarted = true;
    }
    if (start < text.length) this.field += text.slice(start);
    return rows;
  }

  /** The last row, if the text didn't end with a line break. Throws when a quoted field was never closed. */
  end(): string[][] {
    if (this.quoted) throw new TesseraError("invalid-input", "The file ends inside a quoted value: a \" was opened and never closed.");
    const rows: string[][] = [];
    if (this.fieldStarted || this.row.length > 0 || this.field !== "") {
      this.endField();
      this.endRow(rows);
    }
    return rows;
  }

  private endField(): void {
    this.row.push(this.field);
    this.field = "";
    this.fieldStarted = false;
    this.afterQuote = false;
  }

  private endRow(rows: string[][]): void {
    const blank = this.row.length === 1 && this.row[0] === "" && !this.rowHadQuote;
    if (!blank) rows.push(this.row);
    this.row = [];
    this.rowHadQuote = false;
  }
}

export const DELIMITERS = [",", ";", "\t", "|"] as const;

/**
 * The separator `sample` (the start of a file) most likely uses: the one
 * that splits its first lines into the same number of fields, more than
 * one, choosing the most fields. A comma when none does.
 */
export function detectDelimiter(sample: string): string {
  let best: { delimiter: string; fields: number; consistent: boolean } | undefined;
  for (const delimiter of DELIMITERS) {
    const parser = new CsvParser(delimiter);
    // Only whole lines: the sample may end part way through one.
    const rows = parser.push(sample).slice(0, 20);
    if (rows.length === 0) continue;
    const counts = rows.map((r) => r.length);
    const fields = counts[0]!;
    if (fields < 2) continue;
    const consistent = counts.every((n) => n === fields);
    const better = !best || (consistent && !best.consistent) || (consistent === best.consistent && fields > best.fields);
    if (better) best = { delimiter, fields, consistent };
  }
  return best?.delimiter ?? ",";
}
