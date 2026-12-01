import { CancelledError, fromNetworkError, isTesseraError, TesseraError } from "@tessera/core";

/** What was being done when the error happened; it changes how some errors read. */
export interface ErrorContext {
  operation: "connect" | "browse" | "read" | "write" | "query";
  /** "host:port", for messages about reaching the server. */
  server: string;
  user?: string;
  database?: string;
}

interface PgError {
  code?: string;
  message: string;
  detail?: string;
  hint?: string;
  column?: string;
  table?: string;
}

/**
 * Turns a node-postgres error into a TesseraError. Postgres reports errors
 * as SQLSTATE codes: https://www.postgresql.org/docs/current/errcodes-appendix.html
 * Unknown errors are returned unchanged.
 */
export function mapPgError(err: unknown, ctx: ErrorContext): unknown {
  if (isTesseraError(err)) return err;
  const network = fromNetworkError(err, ctx.server);
  if (network) return network;
  if (!(err instanceof Error)) return err;

  const e = err as Error & PgError;
  const detail = [e.message, e.detail, e.hint].filter(Boolean).join("\n");
  const options = { detail, cause: err };
  const code = typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : undefined;

  if (!code) {
    // Errors raised by node-postgres itself rather than the server.
    if (/timeout/i.test(e.message)) return new TesseraError("timeout", `Connecting to ${ctx.server} timed out.`, options);
    if (/terminated|Connection ended|not queryable/i.test(e.message)) {
      return new TesseraError("unreachable", `The connection to ${ctx.server} was closed unexpectedly.`, options);
    }
    if (/does not support SSL/i.test(e.message)) {
      return new TesseraError("unreachable", `${ctx.server} doesn't accept SSL connections. Set SSL mode to "disable".`, options);
    }
    return err;
  }

  switch (code) {
    case "57014":
      return new CancelledError();
    case "25006":
      return new TesseraError("read-only", "This connection is read-only, so the server refused to change anything.", options);
    case "28P01":
      return new TesseraError("auth-failed", `Wrong user name or password for ${ctx.user ?? "this user"} on ${ctx.server}.`, options);
    case "28000":
      return new TesseraError("auth-failed", `${ctx.server} refused the login: ${e.message}`, options);
    case "3D000":
      return new TesseraError("not-found", `The database ${ctx.database ? `"${ctx.database}" ` : ""}doesn't exist on ${ctx.server}.`, options);
    case "42501":
      return new TesseraError("permission-denied", `You don't have permission to do this: ${e.message}`, options);
    case "53300":
      return new TesseraError("unreachable", `${ctx.server} has too many connections open. Try again later.`, options);
    case "23505":
      return new TesseraError("constraint-violation", "A row with this key already exists.", options);
    case "23502":
      return new TesseraError("constraint-violation", `${e.column ? `"${e.column}"` : "A required field"} can't be empty.`, options);
    case "23503":
      return new TesseraError("constraint-violation", "This change would break a reference to another table (foreign key).", options);
    case "23514":
      return new TesseraError("constraint-violation", "A check rule on this table rejected the value.", options);
  }

  // Query editor: show the server's own message; it points at the problem.
  // Detail then only carries what the message doesn't already say.
  if (ctx.operation === "query") {
    if (code.startsWith("08") || code.startsWith("57P")) {
      return new TesseraError("unreachable", `The connection to ${ctx.server} was lost.`, options);
    }
    const extra = [e.detail, e.hint].filter(Boolean).join("\n");
    return new TesseraError("query-failed", e.message, extra ? { detail: extra, cause: err } : { cause: err });
  }

  if (code.startsWith("08") || code.startsWith("57P")) {
    return new TesseraError("unreachable", `The connection to ${ctx.server} was lost.`, options);
  }
  if (code.startsWith("23")) return new TesseraError("constraint-violation", e.message, options);
  if (code.startsWith("22")) return new TesseraError("invalid-input", `A value doesn't fit its column: ${e.message}`, options);
  if (code === "42P01" || code === "3F000") return new TesseraError("not-found", e.message, options);
  return new TesseraError("query-failed", e.message, options);
}
