import { CancelledError, isTesseraError, TesseraError } from "@tessera/core";

/** What was being done when the error happened; it changes how some errors read. */
export interface ErrorContext {
  operation: "connect" | "browse" | "read" | "write" | "query";
  /** The database file. */
  path: string;
  readOnly: boolean;
}

interface SqliteError {
  errcode?: number;
  errstr?: string;
}

/**
 * Turns a node:sqlite error into a TesseraError, by SQLite's result codes:
 * https://www.sqlite.org/rescode.html. Unknown errors are returned unchanged.
 */
export function mapSqliteError(err: unknown, ctx: ErrorContext): unknown {
  if (isTesseraError(err)) return err;
  if (!(err instanceof Error)) return err;
  const extended = (err as Error & SqliteError).errcode;
  if (typeof extended !== "number") return err;
  const message = err.message;
  const options = { detail: message, cause: err };

  switch (extended & 0xff) {
    case 9: // SQLITE_INTERRUPT
      return new CancelledError();
    case 5: // SQLITE_BUSY
    case 6: // SQLITE_LOCKED
      return new TesseraError(
        "timeout",
        "The database is locked by another program, or by an unfinished transaction in the query editor (run COMMIT or ROLLBACK there). Try again.",
        options,
      );
    case 8: // SQLITE_READONLY
      return ctx.readOnly
        ? new TesseraError("read-only", "This connection is read-only, so the database refused to change anything.", options)
        : new TesseraError("permission-denied", `The database file can't be written to. Check its permissions: ${ctx.path}`, options);
    case 23: // SQLITE_AUTH: the read-only connection's authorizer refused ATTACH (or VACUUM INTO)
      return new TesseraError("read-only", "Read-only connections can't attach other database files or write them with VACUUM INTO.", options);
    case 14: // SQLITE_CANTOPEN
      return new TesseraError("not-found", `Couldn't open the database file ${ctx.path}. Check that it exists and that you can read it.`, options);
    case 26: // SQLITE_NOTADB
      return new TesseraError("invalid-input", `${ctx.path} isn't a SQLite database.`, options);
    case 11: // SQLITE_CORRUPT
      return new TesseraError("query-failed", "The database file is damaged.", options);
    case 13: // SQLITE_FULL
      return new TesseraError("query-failed", "The disk is full, so the change couldn't be saved.", options);
    case 3: // SQLITE_PERM
      return new TesseraError("permission-denied", `You don't have permission to do this: ${message}`, options);
  }

  // Query editor: SQLite's own message points at the problem.
  if (ctx.operation === "query") return new TesseraError("query-failed", message, { cause: err });

  switch (extended) {
    case 1555: // SQLITE_CONSTRAINT_PRIMARYKEY
    case 2067: // SQLITE_CONSTRAINT_UNIQUE
    case 2579: // SQLITE_CONSTRAINT_ROWID
      return new TesseraError("constraint-violation", "A row with this key already exists.", options);
    case 1299: {
      // SQLITE_CONSTRAINT_NOTNULL: "NOT NULL constraint failed: table.column"
      const column = /NOT NULL constraint failed: (?:.*\.)?(.+)$/.exec(message)?.[1];
      return new TesseraError("constraint-violation", `${column ? `"${column}"` : "A required field"} can't be empty.`, options);
    }
    case 787: // SQLITE_CONSTRAINT_FOREIGNKEY
      return new TesseraError("constraint-violation", "This change would break a reference to another table (foreign key).", options);
    case 275: // SQLITE_CONSTRAINT_CHECK
      return new TesseraError("constraint-violation", "A check rule on this table rejected the value.", options);
    case 3091: // SQLITE_CONSTRAINT_DATATYPE (STRICT tables)
      return new TesseraError("invalid-input", `A value doesn't fit its column: ${message}`, options);
  }
  switch (extended & 0xff) {
    case 19: // SQLITE_CONSTRAINT, other kinds
      return new TesseraError("constraint-violation", message, options);
    case 18: // SQLITE_TOOBIG
    case 20: // SQLITE_MISMATCH
    case 25: // SQLITE_RANGE
      return new TesseraError("invalid-input", `A value doesn't fit its column: ${message}`, options);
  }
  if (/^no such table/.test(message)) return new TesseraError("not-found", message, options);
  if (/^no such column/.test(message)) return new TesseraError("invalid-input", message, options);
  return new TesseraError("query-failed", message, options);
}
