import { CancelledError, fromNetworkError, isTesseraError, TesseraError } from "@tessera/core";

/** What was being done when the error happened; it changes how some errors read. */
export interface ErrorContext {
  operation: "connect" | "browse" | "read" | "write" | "query";
  /** "host:port" or "host\instance", for messages. */
  server: string;
  user?: string | undefined;
  database?: string | undefined;
}

interface MssqlError {
  code?: string;
  number?: number;
  originalError?: unknown;
  precedingErrors?: MssqlError[];
  message: string;
}

/** The server error behind an mssql error: the first that isn't the generic "statement has been terminated" (3621). */
function serverError(e: MssqlError): MssqlError {
  const all = [...(e.precedingErrors ?? []), e];
  return all.find((x) => x.number !== undefined && x.number !== 3621) ?? e;
}

/**
 * Turns an mssql (tedious) error into a TesseraError, by SQL Server error
 * number: https://learn.microsoft.com/sql/relational-databases/errors-events/database-engine-events-and-errors.
 * Unknown errors are returned unchanged.
 */
export function mapMssqlError(err: unknown, ctx: ErrorContext): unknown {
  if (isTesseraError(err)) return err;
  if (!(err instanceof Error)) return err;
  const e = serverError(err as Error & MssqlError);
  const message = e.message;
  const options = { detail: message, cause: err };
  const code = (err as MssqlError).code;

  if (code === "ECANCEL") return new CancelledError();
  if (code === "ESOCKET" || code === "ECONNCLOSED" || code === "EINSTLOOKUP" || code === "ETIMEOUT") {
    const original = (err as MssqlError).originalError;
    const network = fromNetworkError(original, ctx.server) ?? fromNetworkError((original as MssqlError | undefined)?.originalError, ctx.server);
    if (network) return network;
    if (code === "EINSTLOOKUP") {
      return new TesseraError("unreachable", `Couldn't find the instance ${ctx.server}. Check the instance name, and that SQL Server Browser is running.`, options);
    }
    if (code === "ETIMEOUT") return new TesseraError("timeout", `Connecting to ${ctx.server} timed out.`, options);
    if (/certificate|self[- ]signed|SSL|TLS/i.test(message)) {
      return new TesseraError("unreachable", `The server's certificate for ${ctx.server} isn't trusted. Choose "On, without checking the certificate" if you trust this server.`, options);
    }
    return new TesseraError("unreachable", `Couldn't connect to ${ctx.server}. Check that the server is running and the port is right.`, options);
  }
  if (code === "ELOGIN") {
    if (/certificate|self[- ]signed/i.test(message)) {
      return new TesseraError("unreachable", `The server's certificate for ${ctx.server} isn't trusted. Choose "On, without checking the certificate" if you trust this server.`, options);
    }
    if (/Cannot open database/i.test(message)) {
      return new TesseraError("not-found", `The database ${ctx.database ? `"${ctx.database}" ` : ""}doesn't exist on ${ctx.server}, or this login can't open it.`, options);
    }
    return new TesseraError("auth-failed", `Couldn't sign in to ${ctx.server} as ${ctx.user ?? "this user"}. Check the user name, password and authentication method.`, options);
  }

  switch (e.number) {
    case 3980: // the request was cancelled by an attention
    case 3617:
      return new CancelledError();
    case 18456: // login failed
      return new TesseraError("auth-failed", `Couldn't sign in to ${ctx.server} as ${ctx.user ?? "this user"}.`, options);
    case 4060: // cannot open database
      return new TesseraError("not-found", `The database ${ctx.database ? `"${ctx.database}" ` : ""}doesn't exist on ${ctx.server}, or this login can't open it.`, options);
    case 229: // permission denied on object
    case 230:
    case 262:
    case 297:
    case 300:
    case 916:
      return new TesseraError("permission-denied", `You don't have permission to do this: ${message}`, options);
  }

  // Query editor: the server's own message points at the problem.
  if (ctx.operation === "query") return new TesseraError("query-failed", message, { cause: err });

  switch (e.number) {
    case 2627: // unique or primary key constraint
    case 2601: // unique index
      return new TesseraError("constraint-violation", "A row with this key already exists.", options);
    case 515: {
      // "Cannot insert the value NULL into column 'name', table '…'"
      const column = /column '([^']+)'/.exec(message)?.[1];
      return new TesseraError("constraint-violation", `${column ? `"${column}"` : "A required field"} can't be empty.`, options);
    }
    case 547:
      return /CHECK constraint/i.test(message)
        ? new TesseraError("constraint-violation", "A check rule on this table rejected the value.", options)
        : new TesseraError("constraint-violation", "This change would break a reference to another table (foreign key).", options);
    case 208: // invalid object name
      return new TesseraError("not-found", message, options);
    case 544: // explicit value for an identity column
      return new TesseraError("invalid-input", "This column is filled in automatically (IDENTITY), so leave it empty.", options);
    case 271: // computed column
    case 273: // timestamp/rowversion column
      return new TesseraError("invalid-input", "This column is computed by the server and can't be set.", options);
    case 207: // invalid column name
    case 8152: // string or binary data would be truncated
    case 2628:
    case 245: // conversion failed
    case 241:
    case 242:
    case 8114:
    case 8115: // arithmetic overflow
    case 220:
      return new TesseraError("invalid-input", `A value doesn't fit its column: ${message}`, options);
  }
  if (e.number !== undefined) return new TesseraError("query-failed", message, options);
  return err;
}
