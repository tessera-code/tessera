/**
 * Messages between the adapter (in Electron's main process) and the host
 * process that owns the SQLite connection (host.ts). Both sides only import
 * types from here, so host.ts stays a standalone script.
 *
 * Values cross the process boundary with Node's "advanced" serialization, so
 * BigInt and Uint8Array arrive intact.
 */

export type SqlValue = null | number | bigint | string | Uint8Array;

export interface Statement {
  sql: string;
  params?: SqlValue[];
}

export type Request =
  /** Opens the file. Always the first request a host gets. */
  | { op: "open"; path: string; readOnly: boolean }
  /** One statement: its rows when it returns any, else how many rows it changed. */
  | { op: "query"; statement: Statement }
  /**
   * Statements in one transaction, for applyChanges. Stops and rolls back at
   * the first one that fails, or that changes no rows when `mustChange` says
   * it has to; `stoppedAt` then says which.
   */
  | { op: "transaction"; statements: Statement[]; mustChange: boolean[] }
  /** The query editor: statements run one by one, each keeping at most `maxRows` rows. */
  | { op: "script"; statements: string[]; maxRows: number }
  /** Starts reading a statement's rows, for export; resolves to its columns. One cursor at a time. */
  | { op: "cursor"; statement: Statement }
  /** The cursor's next rows, at most `count`. */
  | { op: "fetch"; count: number };

export interface FetchResult {
  rows: SqlValue[][];
  /** No rows are left; the cursor is closed. */
  done: boolean;
}

export interface ColumnMeta {
  name: string;
  /** The declared type of the column it comes from, or null for expressions. */
  type: string | null;
}

export interface QueryResult {
  columns: ColumnMeta[];
  rows: SqlValue[][];
  /** Rows changed, for statements that return no columns. */
  changes?: number;
  truncated?: boolean;
}

export interface TransactionResult {
  changes: number[];
  /** The statement that changed no rows although it had to; everything was rolled back. */
  stoppedAt?: number;
}

/** A SQLite error as node:sqlite reports it, flattened so it survives serialization. */
export interface HostError {
  message: string;
  code?: string;
  /** SQLite's extended result code, e.g. 2067 for a UNIQUE constraint. */
  errcode?: number;
  errstr?: string;
  /** For transactions: the statement that failed. */
  index?: number;
}

export type Response = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: HostError };
