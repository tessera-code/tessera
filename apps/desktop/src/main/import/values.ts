import type { ColumnKind } from "@tessera/core";

/**
 * One value read from a file: text from CSV, text, numbers, true/false and
 * dates from Excel, any JSON value from JSON (objects and arrays included).
 * Empty cells are null.
 */
export type Cell = string | number | boolean | Date | null | object;

const INTEGER = /^[+-]?(?:0|[1-9]\d*)$/;
const DECIMAL = /^[+-]?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/;
const TRUE = /^(?:true|yes|y|1)$/i;
const FALSE = /^(?:false|no|n|0)$/i;

/** The kind a single value looks like, or null for an empty one. Only `true`/`false` text counts as a boolean. */
export function cellKind(value: Cell): ColumnKind | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (value instanceof Date) return isMidnight(value) ? "date" : "datetime";
  if (typeof value !== "string") return "text";
  const text = value.trim();
  if (INTEGER.test(text)) return "integer";
  if (DECIMAL.test(text)) return "number";
  if (/^(?:true|false)$/i.test(text)) return "boolean";
  if (validDate(text)) return "date";
  if (validDateTime(text)) return "datetime";
  return "text";
}

/**
 * The kind of a column whose values had `kinds`: the one kind they share,
 * integers widened to numbers and dates to date-times when they mix, and
 * text for anything else (or when every value was empty).
 */
export function columnKind(kinds: ReadonlySet<ColumnKind>): ColumnKind {
  if (kinds.size === 1) return [...kinds][0]!;
  if (kinds.size === 2 && kinds.has("integer") && kinds.has("number")) return "number";
  if (kinds.size === 2 && kinds.has("date") && kinds.has("datetime")) return "datetime";
  return "text";
}

/**
 * A cell as the value to insert into a column of `kind`: text, a number, true
 * or false, or a date ("2024-02-29") or date-time ("2024-02-29 13:45:06") as
 * text in the form every engine reads. Integers too big for a double stay
 * text, so they keep every digit. Empty cells become null. Throws a
 * `ValueProblem` when the cell can't be read as that kind.
 */
export function convertCell(value: Cell, kind: ColumnKind): unknown {
  if (value === null || value === undefined || value === "") return null;
  switch (kind) {
    case "text":
      return textOf(value);
    case "integer": {
      if (typeof value === "number" && Number.isInteger(value)) return value;
      const text = typeof value === "string" ? value.trim() : undefined;
      if (text !== undefined && INTEGER.test(text)) {
        const n = Number(text);
        return Number.isSafeInteger(n) ? n : text.replace(/^\+/, "");
      }
      throw new ValueProblem("isn't a whole number");
    }
    case "number": {
      if (typeof value === "number") return value;
      const text = typeof value === "string" ? value.trim() : undefined;
      if (text !== undefined && DECIMAL.test(text)) return Number(text);
      throw new ValueProblem("isn't a number");
    }
    case "boolean": {
      if (typeof value === "boolean") return value;
      if (value === 1 || value === 0) return value === 1;
      const text = typeof value === "string" ? value.trim() : "";
      if (TRUE.test(text)) return true;
      if (FALSE.test(text)) return false;
      throw new ValueProblem("isn't true or false");
    }
    case "date": {
      const dateTime = dateTimeOf(value);
      if (!dateTime) throw new ValueProblem("isn't a date (write dates as 2024-02-29)");
      return dateTime.slice(0, 10);
    }
    case "datetime": {
      const dateTime = dateTimeOf(value);
      if (!dateTime) throw new ValueProblem("isn't a date and time (write them as 2024-02-29 13:45:06)");
      return dateTime;
    }
  }
}

/** Why a cell can't be imported as its column's kind, e.g. "isn't a number". */
export class ValueProblem extends Error {
  constructor(readonly problem: string) {
    super(problem);
    this.name = "ValueProblem";
  }
}

/** A cell as preview text; null for an empty cell. */
export function displayCell(value: Cell): string | null {
  if (value === null || value === undefined) return null;
  return textOf(value);
}

function textOf(value: Cell & {}): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return isMidnight(value) ? dateTimeText(value).slice(0, 10) : dateTimeText(value);
  return JSON.stringify(value);
}

/** `value` as "YYYY-MM-DD HH:MM:SS[.fff]", or undefined when it isn't a date. */
function dateTimeOf(value: Cell): string | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : dateTimeText(value);
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (validDate(text)) return `${text} 00:00:00`;
  const m = DATETIME.exec(text);
  if (!m || !validDateTime(text)) return undefined;
  const [, y, mo, d, h, mi, s = "00", fraction = "", zone] = m;
  // A time with a zone is stored as UTC; one without is kept as written.
  if (zone) return dateTimeText(new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}${fraction.slice(0, 4)}${zone === "Z" ? "Z" : zone.replace(/^([+-]\d{2})(\d{2})$/, "$1:$2")}`));
  return `${y}-${mo}-${d} ${h}:${mi}:${s}${fraction}`;
}

/**
 * A date's UTC fields as text. Excel stores dates without a time zone, and
 * they're read as if in UTC, so UTC gives back what the sheet showed.
 */
function dateTimeText(date: Date): string {
  const iso = date.toISOString();
  const ms = date.getUTCMilliseconds();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}${ms ? iso.slice(19, 23) : ""}`;
}

function isMidnight(date: Date): boolean {
  return date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0;
}

function validDate(text: string): boolean {
  const m = DATE.exec(text);
  return m !== null && realDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

function validDateTime(text: string): boolean {
  const m = DATETIME.exec(text);
  if (!m) return false;
  const [, y, mo, d, h, mi, s = "0"] = m;
  return realDate(Number(y), Number(mo), Number(d)) && Number(h) < 24 && Number(mi) < 60 && Number(s) < 60;
}

function realDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
