import { fromNetworkError, isTesseraError, TesseraError, type ConnectionConfig } from "@tessera/core";
import type { IpcError } from "../shared/ipc";

/**
 * Turns anything an adapter threw into a TesseraError. Adapters should throw
 * TesseraErrors themselves; this catches the network errors they let through.
 * Anything else is left as is and reported as `internal` by `toIpcError`.
 */
export function normalizeError(err: unknown, config?: Pick<ConnectionConfig, "options">): unknown {
  if (isTesseraError(err)) return err;
  return fromNetworkError(err, describeTarget(config)) ?? err;
}

/** "host:port" from the connection options, or a generic phrase. */
export function describeTarget(config?: Pick<ConnectionConfig, "options">): string {
  const host = config?.options["host"];
  const port = config?.options["port"];
  if (typeof host !== "string" || host === "") return "the database server";
  return port === undefined || port === "" ? host : `${host}:${String(port)}`;
}

/**
 * The shape an error takes when it crosses IPC. Expected errors keep their
 * code and message. Unexpected ones become `internal`, with the original
 * message as detail, and are logged.
 */
export function toIpcError(err: unknown, log: (...args: unknown[]) => void = console.error): IpcError {
  if (err instanceof TesseraError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.detail === undefined ? {} : { detail: err.detail }),
      ...(err.hostKey === undefined ? {} : { hostKey: err.hostKey }),
    };
  }
  log("Unexpected error:", err);
  return {
    code: "internal",
    message: "Something went wrong inside Tessera. Please try again, and report it if it keeps happening.",
    detail: err instanceof Error ? err.message : String(err),
  };
}
