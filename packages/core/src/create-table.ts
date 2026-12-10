import { TesseraError } from "./errors.js";

/**
 * The kind of value a column holds, as an import sees it. Each engine
 * names its own type for each kind (`AdapterCapabilities.tableCreation`).
 */
export type ColumnKind = "text" | "integer" | "number" | "boolean" | "date" | "datetime";

export const COLUMN_KINDS: readonly ColumnKind[] = ["text", "integer", "number", "boolean", "date", "datetime"];

/** A column of a table that `createTable` makes. */
export interface NewColumn {
  name: string;
  /** The engine's own type name, e.g. "bigint", "numeric(12, 2)" or "VARCHAR2(4000 CHAR)". */
  type: string;
}

/** Longest column or table name accepted: Oracle's limit, the strictest of the engines. */
export const MAX_NAME_LENGTH = 128;

// A type name: words, then optionally a size in brackets (a number, two numbers, MAX, or a
// number with CHAR or BYTE), then optionally more words: "double precision", "numeric(12, 2)",
// "timestamp with time zone", "nvarchar(max)", "VARCHAR2(4000 CHAR)".
const TYPE_PATTERN = /^[a-z_][a-z0-9_]*(?: [a-z_][a-z0-9_]*)*(?: ?\( *(?:max|\d+(?: *, *\d+)?(?: (?:char|byte))?) *\)(?: [a-z_][a-z0-9_]*)*)?$/i;

/** Why `type` can't be used as a column type, or undefined when it can. */
export function columnTypeProblem(type: string): string | undefined {
  if (!type.trim()) return "Give the column a type.";
  if (!TYPE_PATTERN.test(type.trim())) return `"${type}" doesn't look like a column type. Use a type name such as text, integer or varchar(100).`;
  return undefined;
}

/** Why `name` can't be used as a table or column name, or undefined when it can. */
export function newNameProblem(name: string, what: "table" | "column"): string | undefined {
  if (!name.trim()) return `Give the ${what} a name.`;
  if (name !== name.trim()) return `The ${what} name "${name}" starts or ends with a space.`;
  if (name.length > MAX_NAME_LENGTH) return `The ${what} name "${name.slice(0, 20)}…" is longer than ${MAX_NAME_LENGTH} characters.`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(name)) return `The ${what} name "${name}" contains a control character.`;
  return undefined;
}

/**
 * A CREATE TABLE statement for `columns`, with names quoted by `quote`. All
 * columns allow nulls and there is no primary key: the table holds imported
 * rows as they are. Throws `invalid-input` for a bad name or type, or for two
 * columns whose names differ only in case (most engines treat them as one).
 */
export function createTableStatement(table: string, columns: readonly NewColumn[], quote: (name: string) => string): string {
  if (columns.length === 0) throw new TesseraError("invalid-input", "A new table needs at least one column.");
  const seen = new Set<string>();
  for (const { name, type } of columns) {
    const problem = newNameProblem(name, "column") ?? columnTypeProblem(type);
    if (problem) throw new TesseraError("invalid-input", problem);
    const folded = name.toLowerCase();
    if (seen.has(folded)) throw new TesseraError("invalid-input", `Two columns are named "${name}".`);
    seen.add(folded);
  }
  return `CREATE TABLE ${table} (\n${columns.map((c) => `  ${quote(c.name)} ${c.type.trim()}`).join(",\n")}\n)`;
}

/** Throws `invalid-input` unless `parent` has `length` path parts: the place a table can be created in. */
export function newTablePath(parent: { path: string[] }, length: number, name: string, expected: string): string[] {
  if (parent.path.length !== length || parent.path.some((p) => !p)) {
    throw new TesseraError("invalid-input", `A new table goes in ${expected}.`);
  }
  const problem = newNameProblem(name, "table");
  if (problem) throw new TesseraError("invalid-input", problem);
  return [...parent.path, name];
}
