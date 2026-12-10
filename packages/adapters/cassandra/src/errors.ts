import { fromNetworkError, isTesseraError, TesseraError } from "@tessera/core";

/** What was being done when the error happened; it changes how some errors read. */
export interface ErrorContext {
  operation: "connect" | "browse" | "read" | "write" | "query";
  /** host:port, for messages. */
  server: string;
  user?: string | undefined;
}

// Cassandra's native protocol error codes (cassandra-driver's types.responseErrorCodes).
const BAD_CREDENTIALS = 0x0100;
const UNAVAILABLE = 0x1000;
const OVERLOADED = 0x1001;
const BOOTSTRAPPING = 0x1002;
const WRITE_TIMEOUT = 0x1100;
const READ_TIMEOUT = 0x1200;
const SYNTAX_ERROR = 0x2000;
const UNAUTHORIZED = 0x2100;
const INVALID = 0x2200;
const ALREADY_EXISTS = 0x2400;

/**
 * Turns a cassandra-driver error into a TesseraError: failures to reach any
 * node by the first node's error, server errors by their protocol code.
 * Unknown errors are returned unchanged.
 */
export function mapCassandraError(err: unknown, ctx: ErrorContext): unknown {
  if (isTesseraError(err)) return err;
  if (!(err instanceof Error)) return err;
  const { server } = ctx;
  const options = { detail: err.message, cause: err };

  if (err.name === "NoHostAvailableError") {
    const inner = Object.values((err as { innerErrors?: Record<string, unknown> }).innerErrors ?? {});
    for (const cause of inner) {
      const mapped = mapCassandraError(cause, ctx);
      if (isTesseraError(mapped)) return mapped;
    }
    return new TesseraError("unreachable", `Couldn't connect to ${server}. Check that Cassandra is running there and the port is right.`, options);
  }
  if (err.name === "AuthenticationError" || (err as { code?: unknown }).code === BAD_CREDENTIALS) {
    return new TesseraError("auth-failed", `Couldn't sign in to ${server}${ctx.user ? ` as ${ctx.user}` : ""}. Check the user name and password.`, options);
  }
  const network = fromNetworkError(err, server);
  if (network) return network;
  if (err.name === "OperationTimedOutError") return new TesseraError("timeout", "Cassandra took too long to answer.", options);

  if (err.name === "ResponseError") {
    const code = (err as { code?: number }).code;
    switch (code) {
      case UNAUTHORIZED:
        return new TesseraError("permission-denied", `You don't have permission to do this: ${err.message}`, options);
      case UNAVAILABLE:
      case OVERLOADED:
      case BOOTSTRAPPING:
        return new TesseraError("unreachable", `Not enough Cassandra nodes are available to answer: ${err.message}`, options);
      case READ_TIMEOUT:
      case WRITE_TIMEOUT:
        return new TesseraError("timeout", `Cassandra nodes didn't answer in time: ${err.message}`, options);
      case SYNTAX_ERROR:
        return new TesseraError("query-failed", err.message, options);
      case ALREADY_EXISTS:
        return new TesseraError(ctx.operation === "query" ? "query-failed" : "constraint-violation", err.message, options);
      case INVALID:
        if (/keyspace .* does not exist|table .* does not exist|unconfigured table/i.test(err.message)) {
          return new TesseraError(ctx.operation === "query" ? "query-failed" : "not-found", err.message, options);
        }
        return new TesseraError(ctx.operation === "query" ? "query-failed" : "invalid-input", err.message, options);
    }
    return new TesseraError("query-failed", err.message, options);
  }
  if (err.name === "ArgumentError" || err.name === "TypeError") {
    return new TesseraError(ctx.operation === "query" ? "query-failed" : "invalid-input", err.message, options);
  }
  return err;
}
