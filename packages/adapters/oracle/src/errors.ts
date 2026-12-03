import { CancelledError, isTesseraError, TesseraError } from "@tessera/core";

/** What was being done when the error happened; it changes how some errors read. */
export interface ErrorContext {
  operation: "connect" | "browse" | "read" | "write" | "query";
  /** host:port/service or the connect string, for messages. */
  server: string;
  user?: string | undefined;
}

interface OracleError {
  /** "ORA-01017", "NJS-503", … */
  code?: string;
  /** The ORA number, e.g. 1017. */
  errorNum?: number;
  message: string;
}

/** The message without oracledb's "Help: https://…" line and connection IDs. */
export function cleanMessage(message: string): string {
  return message
    .split("\n")
    .filter((line) => !/^Help: https?:\/\//.test(line.trim()))
    .join("\n")
    .replace(/\s*\(CONNECTION_ID=[^)]*\)/g, "")
    .trim();
}

/** The column in `("SCHEMA"."TABLE"."COLUMN")`, as Oracle names it in ORA-01400 and ORA-01407. */
function columnIn(message: string): string | undefined {
  return /\("[^"]*"\."[^"]*"\."([^"]*)"\)/.exec(message)?.[1];
}

/**
 * Turns an oracledb error into a TesseraError, by ORA number or NJS code
 * (https://docs.oracle.com/error-help/db/). Unknown errors are returned unchanged.
 */
export function mapOracleError(err: unknown, ctx: ErrorContext): unknown {
  if (isTesseraError(err)) return err;
  if (!(err instanceof Error)) return err;
  const e = err as Error & OracleError;
  const message = cleanMessage(e.message);
  const options = { detail: message, cause: err };
  const server = ctx.server;

  switch (e.code) {
    case "NJS-503": // couldn't connect
    case "NJS-511": // listener refused
      if (/ENOTFOUND|EAI_AGAIN/.test(message)) return new TesseraError("unreachable", `Couldn't find the host for ${server}. Check the host name.`, options);
      if (/EHOSTUNREACH|ENETUNREACH/.test(message)) return new TesseraError("unreachable", `${server} isn't reachable from this network. A VPN or SSH tunnel may be needed.`, options);
      if (/ETIMEDOUT/.test(message)) return new TesseraError("timeout", `Connecting to ${server} timed out.`, options);
      return new TesseraError("unreachable", `Couldn't connect to ${server}. Check that the database is running and the port is right.`, options);
    case "NJS-123": // call timeout
      return new TesseraError("timeout", "The database took too long to answer.", options);
    case "NJS-510":
      return new TesseraError("timeout", `Connecting to ${server} timed out.`, options);
    case "NJS-518":
    case "NJS-519":
      return new TesseraError("not-found", `The database's listener at ${server} doesn't know this service name. Check the service name (it's not the SID).`, options);
    case "NJS-500":
    case "NJS-501":
    case "NJS-521":
      return new TesseraError("unreachable", `The connection to ${server} was closed unexpectedly.`, options);
    case "NJS-505":
    case "NJS-506":
    case "NJS-507":
    case "NJS-508":
      return new TesseraError("unreachable", `The TLS connection to ${server} failed: the certificate isn't trusted or doesn't match, or the wallet isn't right.`, options);
    case "NJS-512":
    case "NJS-514":
    case "NJS-515":
      return new TesseraError("invalid-input", `The connect string isn't valid: ${message}`, options);
    case "NJS-516":
    case "NJS-517":
    case "NJS-520":
      return new TesseraError("invalid-input", `Couldn't find "${server}" in a tnsnames.ora. Choose the wallet that holds it, or use host, port and service name.`, options);
    case "NJS-201":
      return new TesseraError("unsupported", "This database's time zone is a region name, so TIMESTAMP WITH LOCAL TIME ZONE values can't be read here. Convert them with TO_CHAR.", options);
  }

  switch (e.errorNum) {
    case 1013: // user requested cancel
      return new CancelledError();
    case 1017: // invalid username/password
    case 1005:
      return new TesseraError("auth-failed", `Couldn't sign in to ${server} as ${ctx.user ?? "this user"}. Check the user name and password.`, options);
    case 28000:
      return new TesseraError("auth-failed", `The account${ctx.user ? ` ${ctx.user}` : ""} is locked. A database administrator can unlock it.`, options);
    case 28001:
      return new TesseraError("auth-failed", `The password for ${ctx.user ?? "this user"} has expired. Change it with SQL*Plus or SQL Developer, then connect again.`, options);
    case 1045:
      return new TesseraError("permission-denied", `${ctx.user ?? "This user"} isn't allowed to connect (it lacks CREATE SESSION).`, options);
    case 12514: // listener doesn't know of the service
    case 12505:
      return new TesseraError("not-found", `The database's listener at ${server} doesn't know this service name. Check the service name (it's not the SID).`, options);
    case 1031: // insufficient privileges
    case 1036:
    case 1720:
    case 1749:
      return new TesseraError("permission-denied", `You don't have permission to do this: ${message}`, options);
    case 3113: // end-of-file on communication channel
    case 3114:
    case 3135:
      return new TesseraError("unreachable", `The connection to ${server} was lost.`, options);
  }

  // Query editor: the server's own message points at the problem.
  if (ctx.operation === "query") return new TesseraError("query-failed", message, { cause: err });

  switch (e.errorNum) {
    case 1: // unique constraint violated
      return new TesseraError("constraint-violation", "A row with this key already exists.", options);
    case 1400: // cannot insert NULL
    case 1407: {
      const column = columnIn(message);
      return new TesseraError("constraint-violation", `${column ? `"${column}"` : "A required field"} can't be empty.`, options);
    }
    case 2290:
      return new TesseraError("constraint-violation", "A check rule on this table rejected the value.", options);
    case 2291: // parent key not found
    case 2292: // child record found
      return new TesseraError("constraint-violation", "This change would break a reference to another table (foreign key).", options);
    case 942: // table or view does not exist
      return new TesseraError("not-found", message, options);
    case 32795: // GENERATED ALWAYS identity column
    case 54013: // virtual column
    case 54017:
      return new TesseraError("invalid-input", "This column is filled in by the database, so leave it empty.", options);
    case 904: // invalid identifier
    case 12899: // value too large for column
    case 1438: // value larger than precision
    case 1722: // invalid number
    case 1830: // date format picture ends before converting
    case 1840:
    case 1841:
    case 1843:
    case 1847:
    case 1858:
    case 1861: // literal does not match format string
    case 1862:
    case 1866:
    case 1878:
    case 932: // inconsistent datatypes
    case 1465: // invalid hex number
    case 6502:
      return new TesseraError("invalid-input", `A value doesn't fit its column: ${message}`, options);
  }
  if (e.errorNum !== undefined || /^(ORA|NJS)-/.test(e.code ?? "")) return new TesseraError("query-failed", message, options);
  return err;
}
