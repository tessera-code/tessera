/**
 * Stable error codes. The UI decides how to react from the code (e.g. offer
 * to re-enter a password on `auth-failed`); the message is shown to the user.
 */
export const ERROR_CODES = [
  // Talking to a database
  "unreachable",
  "auth-failed",
  "timeout",
  "cancelled",
  "not-connected",
  "permission-denied",
  "query-failed",
  "constraint-violation",
  "unsupported",
  // SSH tunnels: the SSH server refused the login, or its host key isn't trusted yet (see `hostKey`)
  "ssh-auth-failed",
  "host-key-unknown",
  "host-key-changed",
  // Tessera itself
  "read-only",
  "confirmation-required",
  // A paid feature on a remote database, without a licence (ADR 0002)
  "licence-required",
  "not-found",
  "invalid-input",
  "settings-read-only",
  "secrets-unavailable",
  "internal",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export function isErrorCode(value: unknown): value is ErrorCode {
  return (ERROR_CODES as readonly unknown[]).includes(value);
}

/** An SSH server's host key, as shown to the user to decide whether to trust it. */
export interface HostKeyInfo {
  host: string;
  port: number;
  /** The key's algorithm, e.g. ssh-ed25519. */
  type: string;
  /** As OpenSSH prints it: SHA256:<base64>. */
  fingerprint: string;
}

export interface TesseraErrorOptions {
  /** The driver's own message, for a "details" section. Never contains secrets. */
  detail?: string;
  /** For `host-key-unknown` and `host-key-changed`: the key the server offered. */
  hostKey?: HostKeyInfo;
  cause?: unknown;
}

/**
 * Every error Tessera expects is a TesseraError. Adapters convert driver
 * errors into one, so the UI sees the same codes for every engine.
 */
export class TesseraError extends Error {
  readonly detail: string | undefined;
  readonly hostKey: HostKeyInfo | undefined;

  constructor(
    readonly code: ErrorCode,
    message: string,
    options: TesseraErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "TesseraError";
    this.detail = options.detail;
    this.hostKey = options.hostKey;
  }
}

export function isTesseraError(err: unknown): err is TesseraError {
  return err instanceof TesseraError;
}

/** Thrown for any write attempted through a connection marked read-only. */
export class ReadOnlyConnectionError extends TesseraError {
  constructor(connectionName: string) {
    super("read-only", `"${connectionName}" is read-only. Turn off read-only mode in its settings to make changes.`);
    this.name = "ReadOnlyConnectionError";
  }
}

/** Thrown when an operation is stopped through its AbortSignal. */
export class CancelledError extends TesseraError {
  constructor() {
    super("cancelled", "The operation was cancelled.");
    this.name = "CancelledError";
  }
}

/** Throws `CancelledError` if `signal` has been aborted. */
export function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new CancelledError();
}

/**
 * Converts the network errors every Node driver can raise into TesseraErrors
 * with a plain-language message. Returns undefined for anything else, so an
 * adapter can try this first and then handle its driver's own errors.
 *
 * `target` names what was being reached, e.g. "db.example.com:5432".
 */
export function fromNetworkError(err: unknown, target: string): TesseraError | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== "string") return undefined;
  const detail = err instanceof Error ? err.message : String(err);
  const options = { detail, cause: err };
  switch (code) {
    case "ECONNREFUSED":
      return new TesseraError("unreachable", `Couldn't connect to ${target}. Check that the server is running and the port is right.`, options);
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return new TesseraError("unreachable", `Couldn't find the host for ${target}. Check the host name.`, options);
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return new TesseraError("unreachable", `${target} isn't reachable from this network. A VPN or SSH tunnel may be needed.`, options);
    case "ECONNRESET":
    case "EPIPE":
      return new TesseraError("unreachable", `The connection to ${target} was closed unexpectedly.`, options);
    case "ETIMEDOUT":
      return new TesseraError("timeout", `Connecting to ${target} timed out.`, options);
    case "CERT_HAS_EXPIRED":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return new TesseraError("unreachable", `The server's TLS certificate for ${target} isn't trusted.`, options);
    default:
      return undefined;
  }
}
