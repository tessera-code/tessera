/**
 * Oracle values as plain JSON-compatible data, as in the other adapters:
 * numbers that a JavaScript number can't hold exactly stay text, binary is
 * "\x0a1b" hex, dates are text in Oracle's own ISO-like form.
 */

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/**
 * An Oracle NUMBER, fetched as its exact decimal text ("123.45", "-.5"):
 * a JavaScript number when that holds it exactly (whole numbers up to 2^53,
 * 15 significant digits otherwise), else the text with a leading 0 added.
 */
export function numberValue(text: string): number | string {
  const normal = text.replace(/^(-?)\./, "$10.");
  if (/^-?\d+$/.test(normal)) {
    const n = Number(normal);
    return Number.isSafeInteger(n) ? n : normal;
  }
  const digits = normal.replace(/[-.]/g, "").replace(/^0+/, "");
  return digits.length <= 15 ? Number(normal) : normal;
}

/**
 * A date or time from the query editor. Oracle DATE and TIMESTAMP values
 * arrive as Dates holding the server's wall-clock time in local time, so
 * they're written back out from the local parts; TIMESTAMP WITH TIME ZONE
 * arrives as the instant, written out in UTC.
 */
function dateText(d: Date, type: string): string {
  if (/TIME ZONE/.test(type) && !/LOCAL/.test(type)) return d.toISOString().replace("T", " ").replace("Z", " +00:00");
  const date = `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return type.startsWith("DATE") ? `${date} ${time}` : `${date} ${time}.${pad(d.getMilliseconds(), 3)}`;
}

/**
 * A value from oracledb, given its column's Oracle type name ("NUMBER",
 * "DATE", "TIMESTAMP(6)", …). NUMBER and FLOAT columns are fetched as text
 * (see `fetchTypeHandler`), so their text is turned back into numbers here.
 */
export function toJsonSafe(value: unknown, type = ""): unknown {
  if (value === null || value === undefined) return null;
  const t = type.toUpperCase();
  if (typeof value === "string") return t === "NUMBER" || t.startsWith("FLOAT") ? numberValue(value) : value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : dateText(value, t);
  if (Buffer.isBuffer(value)) return `\\x${value.toString("hex")}`;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (ArrayBuffer.isView(value)) return Array.from(value as unknown as ArrayLike<number>); // VECTOR
  if (typeof value === "object") return JSON.parse(JSON.stringify(value)) as unknown;
  return value;
}

export interface ColumnType {
  /** ALL_TAB_COLS.DATA_TYPE, e.g. "VARCHAR2", "NUMBER", "TIMESTAMP(6) WITH TIME ZONE". */
  name: string;
  /** In characters for character types, else bytes. */
  length: number;
  /** "C" when the length is in characters, "B" in bytes. */
  charUsed: string | null;
  precision: number | null;
  scale: number | null;
}

/** A column's type as Oracle writes it: VARCHAR2(100), NUMBER(10,2), RAW(16), TIMESTAMP(6). */
export function columnType({ name, length, charUsed, precision, scale }: ColumnType): string {
  const t = name.toUpperCase();
  if (t === "VARCHAR2" || t === "CHAR") return `${t}(${length}${charUsed === "B" ? " BYTE" : ""})`;
  if (t === "NVARCHAR2" || t === "NCHAR" || t === "RAW") return `${t}(${length})`;
  if (t === "NUMBER") {
    if (precision === null) return scale === 0 ? "INTEGER" : "NUMBER";
    return scale ? `NUMBER(${precision},${scale})` : `NUMBER(${precision})`;
  }
  if (t === "FLOAT" && precision !== null && precision !== 126) return `FLOAT(${precision})`;
  return t;
}

/** Types Oracle can't sort or compare (ORDER BY, =, DISTINCT). */
export const UNORDERABLE = /^(CLOB|NCLOB|BLOB|BFILE|LONG|XMLTYPE|JSON|VECTOR|SDO_|ANYDATA)/i;

/**
 * How `read` selects a column so it comes back exact and as Tessera shows
 * it: dates and timestamps as text (with every fractional digit), and
 * numbers as text, converted by `numberValue`. Undefined: select it as it is.
 */
export function exactSelect(type: string): string | undefined {
  const t = type.toUpperCase();
  if (t === "DATE") return `TO_CHAR({col}, 'YYYY-MM-DD HH24:MI:SS')`;
  const ts = /^TIMESTAMP(?:\((\d)\))?( WITH (LOCAL )?TIME ZONE)?$/.exec(t);
  if (ts) {
    const digits = Number(ts[1] ?? 6);
    const fraction = digits > 0 ? `.FF${digits}` : "";
    if (ts[2] && !ts[3]) return `TO_CHAR({col}, 'YYYY-MM-DD HH24:MI:SS${fraction} TZH:TZM')`;
    return `TO_CHAR({col}, 'YYYY-MM-DD HH24:MI:SS${fraction}')`;
  }
  return undefined;
}
