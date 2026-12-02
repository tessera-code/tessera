import { CancelledError, fromNetworkError, isTesseraError, ShellSyntaxError, TesseraError } from "@tessera/core";

/** What was being done when the error happened; it changes how some errors read. */
export interface ErrorContext {
  operation: "connect" | "browse" | "read" | "write" | "query";
  /** "host:port" or the connection string's hosts, for messages. */
  server: string;
  user?: string | undefined;
  /** Whether TLS was asked for, for hints when the handshake fails. */
  tls?: boolean | undefined;
}

interface MongoErrorFields {
  code?: number | string;
  codeName?: string;
  errorLabels?: string[];
  cause?: unknown;
}

/**
 * Turns a MongoDB driver error into a TesseraError. Server error codes:
 * https://www.mongodb.com/docs/manual/reference/error-codes/. Unknown errors
 * are returned unchanged.
 */
export function mapMongoError(err: unknown, ctx: ErrorContext): unknown {
  if (isTesseraError(err)) return err;
  if (err instanceof ShellSyntaxError) return new TesseraError("query-failed", err.message, { cause: err });
  if (!(err instanceof Error)) return err;
  const e = err as Error & MongoErrorFields;
  const message = e.message;
  const options = { detail: message, cause: err };

  if (e.name === "AbortError") return new CancelledError();

  // Couldn't reach a server: the driver reports why in the message or the cause.
  if (/^Mongo(ServerSelection|Network|NetworkTimeout|TopologyClosed)Error$/.test(e.name)) {
    const network = fromNetworkError(e.cause, ctx.server) ?? fromNetworkError(err, ctx.server);
    if (network) return network;
    if (/ECONNREFUSED/.test(message)) {
      return new TesseraError("unreachable", `Couldn't connect to ${ctx.server}. Check that the server is running and the port is right.`, options);
    }
    if (/ENOTFOUND|EAI_AGAIN|querySrv|querytxt/i.test(message)) return new TesseraError("unreachable", `Couldn't find the host for ${ctx.server}. Check the host name.`, options);
    if (/certificate|self[- ]signed|SSL|TLS|handshake/i.test(message)) {
      return new TesseraError("unreachable", `The TLS connection to ${ctx.server} failed. If the server doesn't use TLS, set TLS to "Off"; if its certificate isn't trusted, choose "On, without checking the certificate".`, options);
    }
    if (/timed out|ETIMEDOUT/i.test(message)) {
      const hint = ctx.tls ? ` If the server doesn't use TLS, set TLS to "Off".` : "";
      return new TesseraError("timeout", `Connecting to ${ctx.server} timed out.${hint}`, options);
    }
    const hint = ctx.tls ? ` If the server doesn't use TLS, set TLS to "Off".` : "";
    return new TesseraError("unreachable", `Couldn't connect to ${ctx.server}.${hint}`, options);
  }
  if (e.name === "MongoParseError" || e.name === "MongoInvalidArgumentError" || e.name === "MongoAPIError") {
    return new TesseraError(ctx.operation === "query" ? "query-failed" : "invalid-input", message, { cause: err });
  }

  const code = typeof e.code === "number" ? e.code : undefined;
  switch (code) {
    case 18: // AuthenticationFailed
      return new TesseraError("auth-failed", `Wrong user name or password for ${ctx.user ?? "this user"} on ${ctx.server}.`, options);
    case 13: // Unauthorized
      return new TesseraError("permission-denied", `You don't have permission to do this: ${message}`, options);
    case 11601: // Interrupted
      return new CancelledError();
    case 50: // MaxTimeMSExpired
      return new TesseraError("timeout", "The operation took too long and the server stopped it.", options);
  }
  if (e.name === "MongoServerError" && /Authentication failed/i.test(message)) {
    return new TesseraError("auth-failed", `Wrong user name or password for ${ctx.user ?? "this user"} on ${ctx.server}.`, options);
  }

  // Query editor: the server's own message points at the problem.
  if (ctx.operation === "query") return new TesseraError("query-failed", message, { cause: err });

  switch (code) {
    case 11000: // DuplicateKey
    case 11001:
      return new TesseraError("constraint-violation", "A document with this key already exists.", options);
    case 121: // DocumentValidationFailure
      return new TesseraError("constraint-violation", "The collection's validation rules rejected the document.", options);
    case 66: // ImmutableField
      return new TesseraError("invalid-input", "A document's _id can't be changed. Insert a new document instead.", options);
    case 26: // NamespaceNotFound
      return new TesseraError("not-found", message, options);
    case 2: // BadValue
    case 9: // FailedToParse
    case 14: // TypeMismatch
    case 52: // DollarPrefixedFieldName
    case 56: // EmptyFieldName
    case 57: // DottedFieldName
      return new TesseraError("invalid-input", message, options);
  }
  if (code !== undefined || /^Mongo/.test(e.name)) return new TesseraError("query-failed", message, options);
  return err;
}
