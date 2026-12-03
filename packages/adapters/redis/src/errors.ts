import { CancelledError, fromNetworkError, isTesseraError, TesseraError } from "@tessera/core";

/** What was being done when the error happened; it changes how some errors read. */
export interface ErrorContext {
  operation: "connect" | "browse" | "read" | "write" | "query";
  /** host:port, for messages. */
  server: string;
  user?: string | undefined;
}

/**
 * Turns an ioredis error into a TesseraError: network errors by code, Redis
 * error replies by their prefix (WRONGPASS, NOPERM, …). Unknown errors are
 * returned unchanged.
 */
export function mapRedisError(err: unknown, ctx: ErrorContext): unknown {
  if (isTesseraError(err)) return err;
  if (!(err instanceof Error)) return err;
  const server = ctx.server;
  const network = fromNetworkError(err, server);
  if (network) return network;
  const message = err.message;
  const options = { detail: message, cause: err };
  const prefix = /^([A-Z][A-Z_-]+)\b/.exec(message)?.[1] ?? "";

  if (/^(Connection is closed|Stream isn't writeable)/.test(message)) {
    return new TesseraError("unreachable", `The connection to ${server} was lost.`, options);
  }
  if (/^Command timed out/.test(message)) return new TesseraError("timeout", "The server took too long to answer.", options);
  switch (prefix) {
    case "WRONGPASS":
    case "INVALIDPASSWORD":
      return new TesseraError("auth-failed", `Couldn't sign in to ${server}${ctx.user ? ` as ${ctx.user}` : ""}. Check the user name and password.`, options);
    case "NOAUTH":
      return new TesseraError("auth-failed", `${server} needs a password. Enter it in the connection's settings.`, options);
    case "NOPERM":
      return new TesseraError("permission-denied", `You don't have permission to do this: ${message}`, options);
    case "READONLY":
      return new TesseraError("permission-denied", `${server} is a read-only replica, so it can't change data. Connect to the primary to make changes.`, options);
    case "LOADING":
      return new TesseraError("unreachable", `${server} is still loading its data. Try again in a moment.`, options);
    case "MASTERDOWN":
    case "CLUSTERDOWN":
      return new TesseraError("unreachable", `${server} can't serve requests right now: ${message}`, options);
    case "MOVED":
    case "ASK":
      return new TesseraError("unsupported", `${server} is part of a Redis Cluster, which Tessera doesn't support yet.`, options);
    case "UNBLOCKED":
      return new CancelledError();
  }
  if (/^ERR (invalid password|Client sent AUTH, but no password is set|AUTH <password> called without)/i.test(message)) {
    return new TesseraError("auth-failed", `Couldn't sign in to ${server}. Check the password.`, options);
  }
  if (ctx.operation === "query") return new TesseraError("query-failed", message, { cause: err });
  if (prefix === "WRONGTYPE") return new TesseraError("invalid-input", "The key holds a different type of value than this change expects. Reload and try again.", options);
  if (err.name === "ReplyError") return new TesseraError("query-failed", message, options);
  return err;
}
