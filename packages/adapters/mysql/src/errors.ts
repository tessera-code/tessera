import { CancelledError, fromNetworkError, isTesseraError, TesseraError } from "@tessera/core";

/** What was being done when the error happened; it changes how some errors read. */
export interface ErrorContext {
  operation: "connect" | "browse" | "read" | "write" | "query";
  /** "host:port", for messages about reaching the server. */
  server: string;
  user?: string;
  database?: string | undefined;
}

interface MysqlError {
  code?: string;
  errno?: number;
  sqlMessage?: string;
  message: string;
}

/**
 * Turns a mysql2 error into a TesseraError. MySQL and MariaDB share error
 * numbers: https://dev.mysql.com/doc/mysql-errors/8.4/en/server-error-reference.html
 * Unknown errors are returned unchanged.
 */
export function mapMysqlError(err: unknown, ctx: ErrorContext): unknown {
  if (isTesseraError(err)) return err;
  if (!(err instanceof Error)) return err;
  const e = err as Error & MysqlError;
  // mysql2 reports socket errors with the Node code (ECONNREFUSED, …) in `code`.
  if (!e.errno || e.errno < 1000) {
    const network = fromNetworkError(err, ctx.server);
    if (network) return network;
  }
  const message = e.sqlMessage ?? e.message;
  const options = { detail: message, cause: err };

  switch (e.code) {
    case "PROTOCOL_CONNECTION_LOST":
    case "ECONNRESET":
      return new TesseraError("unreachable", `The connection to ${ctx.server} was lost.`, options);
    case "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED":
      return new TesseraError(
        "auth-failed",
        `${ctx.server} signs in with caching_sha2_password, which needs an encrypted connection over a network. Set SSL to "Required".`,
        options,
      );
    case "HANDSHAKE_NO_SSL_SUPPORT":
      return new TesseraError("unreachable", `${ctx.server} doesn't accept SSL connections. Set SSL mode to "disable".`, options);
    case "ETIMEDOUT":
      return new TesseraError("timeout", `Connecting to ${ctx.server} timed out.`, options);
  }

  switch (e.errno) {
    case 1317: // ER_QUERY_INTERRUPTED
      return new CancelledError();
    case 1045: // ER_ACCESS_DENIED_ERROR
      return new TesseraError("auth-failed", `Wrong user name or password for ${ctx.user ?? "this user"} on ${ctx.server}.`, options);
    case 1049: // ER_BAD_DB_ERROR
      return new TesseraError("not-found", `The database ${ctx.database ? `"${ctx.database}" ` : ""}doesn't exist on ${ctx.server}.`, options);
    case 1044: // ER_DBACCESS_DENIED_ERROR
    case 1142: // ER_TABLEACCESS_DENIED_ERROR
    case 1143: // ER_COLUMNACCESS_DENIED_ERROR
    case 1227: // ER_SPECIFIC_ACCESS_DENIED_ERROR
      return new TesseraError("permission-denied", `You don't have permission to do this: ${message}`, options);
    case 1792: // ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION
      return new TesseraError("read-only", "This connection is read-only, so the server refused to change anything.", options);
    case 1040: // ER_CON_COUNT_ERROR
      return new TesseraError("unreachable", `${ctx.server} has too many connections open. Try again later.`, options);
    case 2013: // CR_SERVER_LOST
    case 2006: // CR_SERVER_GONE_ERROR
      return new TesseraError("unreachable", `The connection to ${ctx.server} was lost.`, options);
  }

  // Query editor: the server's own message points at the problem.
  if (ctx.operation === "query") return new TesseraError("query-failed", message, { cause: err });

  switch (e.errno) {
    case 1062: // ER_DUP_ENTRY
      return new TesseraError("constraint-violation", "A row with this key already exists.", options);
    case 1048: // ER_BAD_NULL_ERROR: "Column 'name' cannot be null"
    case 1364: {
      // ER_NO_DEFAULT_FOR_FIELD: "Field 'name' doesn't have a default value"
      const column = /'([^']+)'/.exec(message)?.[1];
      return new TesseraError("constraint-violation", `${column ? `"${column}"` : "A required field"} can't be empty.`, options);
    }
    case 1451: // ER_ROW_IS_REFERENCED_2
    case 1452: // ER_NO_REFERENCED_ROW_2
      return new TesseraError("constraint-violation", "This change would break a reference to another table (foreign key).", options);
    case 3819: // ER_CHECK_CONSTRAINT_VIOLATED
    case 4025: // MariaDB ER_CONSTRAINT_FAILED
      return new TesseraError("constraint-violation", "A check rule on this table rejected the value.", options);
    case 1146: // ER_NO_SUCH_TABLE
      return new TesseraError("not-found", message, options);
    case 1054: // ER_BAD_FIELD_ERROR
    case 1264: // ER_WARN_DATA_OUT_OF_RANGE
    case 1265: // WARN_DATA_TRUNCATED
    case 1292: // ER_TRUNCATED_WRONG_VALUE
    case 1366: // ER_TRUNCATED_WRONG_VALUE_FOR_FIELD
    case 1406: // ER_DATA_TOO_LONG
    case 3140: // ER_INVALID_JSON_TEXT
      return new TesseraError("invalid-input", `A value doesn't fit its column: ${message}`, options);
  }
  if (e.errno) return new TesseraError("query-failed", message, options);
  return err;
}
