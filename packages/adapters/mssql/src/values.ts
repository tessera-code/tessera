/**
 * SQL Server values as plain JSON-compatible data. With `useUTC`, tedious
 * reads date and time values as UTC Dates, so the server's own value is the
 * Date's UTC parts: they are written back out as the text SQL Server would
 * show. Binary is "\x0a1b" hex and big integers are text, as in the other adapters.
 */

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

function datePart(d: Date): string {
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function timePart(d: Date, withMs: boolean): string {
  const base = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return withMs ? `${base}.${pad(d.getUTCMilliseconds(), 3)}` : base;
}

/** A value from a query, given its column's declared type (e.g. "datetime2", "date"). */
export function toJsonSafe(value: unknown, type = ""): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    switch (type.toLowerCase()) {
      case "date":
        return datePart(value);
      case "time":
        return timePart(value, true);
      case "smalldatetime":
        return `${datePart(value)} ${timePart(value, false)}`;
      case "datetimeoffset":
        return value.toISOString();
      default:
        return `${datePart(value)} ${timePart(value, true)}`;
    }
  }
  if (Buffer.isBuffer(value)) return `\\x${value.toString("hex")}`;
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (typeof value === "string" && type.toLowerCase() === "bigint" && /^-?\d+$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value;
  }
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  if (typeof value === "object") return JSON.parse(JSON.stringify(value)) as unknown;
  return value;
}

export interface ColumnType {
  /** sys.types name, e.g. "nvarchar". */
  name: string;
  /** sys.columns.max_length, in bytes (-1 for max). */
  maxLength: number;
  precision: number;
  scale: number;
}

/** A column's type as SQL Server writes it: nvarchar(100), decimal(10,2), varbinary(max), datetime2(3). */
export function columnType({ name, maxLength, precision, scale }: ColumnType): string {
  const t = name.toLowerCase();
  const len = (bytes: number) => (bytes === -1 ? "max" : String(bytes));
  if (t === "nvarchar" || t === "nchar") return `${t}(${maxLength === -1 ? "max" : maxLength / 2})`;
  if (t === "varchar" || t === "char" || t === "varbinary" || t === "binary") return `${t}(${len(maxLength)})`;
  if (t === "decimal" || t === "numeric") return `${t}(${precision},${scale})`;
  if ((t === "datetime2" || t === "time" || t === "datetimeoffset") && scale !== 7) return `${t}(${scale})`;
  return t;
}

/**
 * How `read` selects a column so its value comes back exact: dates and
 * times as SQL Server's own text, and decimals too long for a JavaScript
 * number as text. Undefined: select it as it is.
 */
export function exactSelect(type: ColumnType): string | undefined {
  const t = type.name.toLowerCase();
  if (t === "datetime2" || t === "datetime" || t === "smalldatetime") return "CONVERT(varchar(27), {col}, 121)";
  if (t === "date") return "CONVERT(varchar(10), {col}, 23)";
  if (t === "time") return "CONVERT(varchar(16), {col})";
  if (t === "datetimeoffset") return "CONVERT(varchar(34), {col})";
  if ((t === "decimal" || t === "numeric") && type.precision > 15) return "CONVERT(varchar(50), {col})";
  if (t === "money") return "CONVERT(varchar(30), {col}, 2)";
  return undefined;
}
