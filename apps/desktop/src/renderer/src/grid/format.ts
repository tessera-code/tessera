import type { FieldInfo } from "@tessera/core";

/**
 * How grid cells show and copy values. Values arrive JSON-compatible (see
 * `DataRecord`): exact numbers and dates may be strings, binary is "\x…" hex.
 */

export type CellKind = "null" | "bool" | "number" | "json" | "binary" | "date" | "text";

export interface CellDisplay {
  kind: CellKind;
  /** One line, shortened for the grid. */
  text: string;
  /** The whole value, when `text` doesn't show all of it. */
  full?: string;
}

const MAX_CELL_CHARS = 200;
const NUMERIC_TYPE = /^(?:numeric|decimal|money|bigint|smallint|mediumint|tinyint|integer|int\d?|real|double|float\d?|number|long|serial|bigserial)\b/i;
const DATE_TYPE = /date|time/i;
const BINARY_TYPE = /bytea|binary|blob|bytes|^bit\b/i;

export function displayCell(value: unknown, field?: Pick<FieldInfo, "type">): CellDisplay {
  if (value === null || value === undefined) return { kind: "null", text: "NULL" };
  if (typeof value === "boolean") return { kind: "bool", text: String(value) };
  if (typeof value === "number") return { kind: "number", text: String(value) };
  if (typeof value === "object") {
    const compact = JSON.stringify(value);
    return { kind: "json", ...shorten(compact), full: JSON.stringify(value, null, 2) };
  }
  const text = String(value);
  const type = field?.type ?? "";
  if (type && BINARY_TYPE.test(type) && /^\\x[0-9a-f]*$/i.test(text)) {
    const bytes = (text.length - 2) / 2;
    return { kind: "binary", text: `binary · ${bytes.toLocaleString()} ${bytes === 1 ? "byte" : "bytes"}`, full: text };
  }
  if (type && NUMERIC_TYPE.test(type) && /^-?\d/.test(text)) return { kind: "number", text };
  if (type && DATE_TYPE.test(type) && !/interval/i.test(type)) return { kind: "date", text };
  return { kind: "text", ...shorten(text) };
}

function shorten(text: string): { text: string; full?: string } {
  const oneLine = text.replace(/\r?\n/g, " ↵ ").replace(/\t/g, " ");
  if (oneLine === text && text.length <= MAX_CELL_CHARS) return { text };
  return {
    text: oneLine.length > MAX_CELL_CHARS ? `${oneLine.slice(0, MAX_CELL_CHARS)}…` : oneLine,
    full: text,
  };
}

/** A value as copied to the clipboard: NULL becomes empty, objects become JSON. */
export function clipboardText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/**
 * Tab-separated text that spreadsheets paste as cells. Fields holding a tab,
 * newline or quote are quoted the way Excel and Google Sheets expect.
 */
export function toTsv(rows: unknown[][], header?: string[]): string {
  const cell = (v: unknown) => {
    const text = clipboardText(v);
    return /[\t\n\r"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = (header ? [header, ...rows] : rows).map((r) => r.map(cell).join("\t"));
  return lines.join("\n");
}
