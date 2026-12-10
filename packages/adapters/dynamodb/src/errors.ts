import { CancelledError, fromNetworkError, isTesseraError, TesseraError } from "@tessera/core";

/** What was being done when the error happened; it changes how some errors read. */
export interface ErrorContext {
  operation: "connect" | "browse" | "read" | "write" | "query";
  /** The endpoint or region, for messages. */
  server: string;
}

const AUTH = new Set(["UnrecognizedClientException", "InvalidSignatureException", "ExpiredTokenException", "IncompleteSignature", "MissingAuthenticationToken"]);
const THROTTLED = new Set(["ProvisionedThroughputExceededException", "ThrottlingException", "RequestLimitExceeded", "LimitExceededException"]);

/**
 * Turns an AWS SDK error into a TesseraError, by the error's name (the
 * service's exception type). Unknown errors are returned unchanged.
 */
export function mapDynamoError(err: unknown, ctx: ErrorContext): unknown {
  if (isTesseraError(err)) return err;
  if (!(err instanceof Error)) return err;
  const { server } = ctx;
  const options = { detail: err.message, cause: err };
  const query = ctx.operation === "query";

  if (err.name === "AbortError") return new CancelledError();
  if (AUTH.has(err.name)) {
    return new TesseraError("auth-failed", `AWS didn't accept the credentials for ${server}: ${err.message} Check the access key and its secret, or the profile.`, options);
  }
  if (err.name === "CredentialsProviderError") {
    return new TesseraError("auth-failed", `No AWS credentials were found: ${err.message} Choose a profile that exists, or sign in with an access key.`, options);
  }
  if (err.name === "AccessDeniedException") return new TesseraError("permission-denied", `You don't have permission to do this: ${err.message}`, options);
  if (err.name === "ResourceNotFoundException") return new TesseraError(query ? "query-failed" : "not-found", err.message, options);
  if (err.name === "ConditionalCheckFailedException" || err.name === "DuplicateItemException" || err.name === "TransactionConflictException") {
    return new TesseraError(query ? "query-failed" : "constraint-violation", err.message, options);
  }
  if (err.name === "ValidationException" || err.name === "SerializationException") {
    return new TesseraError(query ? "query-failed" : "invalid-input", err.message, options);
  }
  if (THROTTLED.has(err.name)) return new TesseraError("timeout", `DynamoDB is limiting requests to this table right now. Try again in a moment. (${err.message})`, options);
  if (err.name === "TimeoutError" || err.name === "RequestTimeout") return new TesseraError("timeout", `${server} took too long to answer.`, options);
  const network = fromNetworkError(err, server) ?? fromNetworkError((err as { cause?: unknown }).cause, server);
  if (network) return network;
  if (err.name === "InternalServerError" || err.name === "ServiceUnavailable") {
    return new TesseraError("unreachable", `DynamoDB couldn't answer just now: ${err.message}`, options);
  }
  if (query && (err as { $metadata?: unknown }).$metadata) return new TesseraError("query-failed", err.message, options);
  return err;
}
