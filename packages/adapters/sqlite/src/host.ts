/**
 * The SQLite host: a small child process that owns one connection to one
 * database file. node:sqlite is synchronous and a running statement can't be
 * interrupted, so the adapter keeps it out of Electron's main process and
 * stops a statement by ending this process (see client.ts).
 *
 * Runs as-is under Node 24 (types are stripped) and is bundled for the app,
 * so it imports nothing but Node built-ins and types.
 */
import { constants, DatabaseSync, type StatementSync } from "node:sqlite";
import type { FetchResult, HostError, QueryResult, Request, Response, SqlValue, Statement, TransactionResult } from "./protocol.js";

/** How long a statement waits for another connection's lock before failing with SQLITE_BUSY. */
const BUSY_TIMEOUT_MS = 3000;

let db: DatabaseSync | undefined;

function open(path: string, readOnly: boolean): void {
  db?.close();
  // Foreign keys are enforced, as most apps that use a SQLite file expect.
  // Double-quoted strings stay identifiers, and extensions can't be loaded.
  db = new DatabaseSync(path, { readOnly, timeout: BUSY_TIMEOUT_MS, enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false });
  // Defensive mode stops SQL from corrupting the file (writable_schema and the like).
  db.enableDefensive(true);
  if (readOnly) {
    // A read-only connection can still write a new file with VACUUM INTO, which
    // attaches it first. Refusing ATTACH closes that gap.
    db.setAuthorizer((action) => (action === constants.SQLITE_ATTACH ? constants.SQLITE_DENY : constants.SQLITE_OK));
  }
}

function connection(): DatabaseSync {
  if (!db) throw new Error("The database isn't open.");
  return db;
}

function prepare(sql: string): StatementSync {
  const statement = connection().prepare(sql);
  statement.setReturnArrays(true);
  // Integers come back as BigInt so none lose precision; the adapter turns safe ones into numbers.
  statement.setReadBigInts(true);
  return statement;
}

function columnsOf(statement: StatementSync): QueryResult["columns"] {
  return statement.columns().map((c) => ({ name: c.name, type: c.type }));
}

function query({ sql, params = [] }: Statement, maxRows = Infinity): QueryResult {
  const statement = prepare(sql);
  const columns = columnsOf(statement);
  if (columns.length === 0) return { columns, rows: [], changes: Number(statement.run(...params).changes) };
  const rows: SqlValue[][] = [];
  let truncated = false;
  for (const row of statement.iterate(...params)) {
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    rows.push(row as unknown as SqlValue[]);
  }
  return truncated ? { columns, rows, truncated } : { columns, rows };
}

/** The statement `fetch` reads from. */
let cursor: Iterator<unknown> | undefined;

function openCursor({ sql, params = [] }: Statement): QueryResult["columns"] {
  cursor?.return?.();
  cursor = undefined;
  const statement = prepare(sql);
  const columns = columnsOf(statement);
  if (columns.length === 0) throw new Error("This statement doesn't return rows, so there is nothing to export.");
  cursor = statement.iterate(...params);
  return columns;
}

function fetch(count: number): FetchResult {
  if (!cursor) throw new Error("No rows are being read.");
  const rows: SqlValue[][] = [];
  while (rows.length < count) {
    const next = cursor.next();
    if (next.done) {
      cursor = undefined;
      return { rows, done: true };
    }
    rows.push(next.value as SqlValue[]);
  }
  return { rows, done: false };
}

function transaction(statements: Statement[], mustChange: boolean[]): TransactionResult {
  const db = connection();
  db.exec("BEGIN IMMEDIATE");
  const changes: number[] = [];
  try {
    for (const [index, st] of statements.entries()) {
      let changed: number;
      try {
        changed = Number(prepare(st.sql).run(...(st.params ?? [])).changes);
      } catch (err) {
        throw Object.assign(err as Error, { index });
      }
      if (changed === 0 && mustChange[index]) {
        db.exec("ROLLBACK");
        return { changes, stoppedAt: index };
      }
      changes.push(changed);
    }
    db.exec("COMMIT");
    return { changes };
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

function handle(request: Request): unknown {
  switch (request.op) {
    case "open":
      open(request.path, request.readOnly);
      return null;
    case "query":
      return query(request.statement);
    case "transaction":
      return transaction(request.statements, request.mustChange);
    case "script":
      return request.statements.map((sql) => query({ sql }, request.maxRows));
    case "cursor":
      return openCursor(request.statement);
    case "fetch":
      return fetch(request.count);
  }
}

function toHostError(err: unknown): HostError {
  const e = err as Partial<HostError> & { message?: unknown };
  const out: HostError = { message: typeof e?.message === "string" ? e.message : String(err) };
  if (typeof e?.code === "string") out.code = e.code;
  if (typeof e?.errcode === "number") out.errcode = e.errcode;
  if (typeof e?.errstr === "string") out.errstr = e.errstr;
  if (typeof e?.index === "number") out.index = e.index;
  return out;
}

process.on("message", (message: { id: number; request: Request }) => {
  let response: Response;
  try {
    response = { id: message.id, ok: true, value: handle(message.request) };
  } catch (err) {
    response = { id: message.id, ok: false, error: toHostError(err) };
  }
  process.send?.(response);
});

// The adapter disconnects to close the connection cleanly; it ends the process outright to cancel.
process.on("disconnect", () => {
  try {
    db?.close();
  } finally {
    process.exit(0);
  }
});
