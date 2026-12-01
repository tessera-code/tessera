import type { z } from "zod";
import { TesseraError } from "@tessera/core";
import type { IpcResult } from "../shared/ipc";
import { toIpcError } from "./errors";
import { parse } from "./validation";

export type ArgsOf<S extends readonly z.ZodType[]> = { [I in keyof S]: z.infer<S[I]> };

/**
 * Wraps a handler so that it validates each argument against its schema,
 * rejects untrusted senders, and always resolves to an IpcResult instead of
 * throwing. Kept free of Electron imports so it can be unit-tested.
 */
export function wrapHandler<const S extends readonly z.ZodType[], R>(
  schemas: S,
  handler: (...args: ArgsOf<S>) => R | Promise<R>,
  log?: (...args: unknown[]) => void,
): (trustedSender: boolean, raw: unknown[]) => Promise<IpcResult<Awaited<R>>> {
  return async (trustedSender, raw) => {
    try {
      if (!trustedSender) throw new TesseraError("permission-denied", "Blocked a call from an untrusted page.");
      if (raw.length > schemas.length) throw new TesseraError("invalid-input", "Too many arguments.");
      const args = schemas.map((schema, i) => parse(schema, raw[i])) as ArgsOf<S>;
      return { ok: true, value: await handler(...args) };
    } catch (err) {
      return { ok: false, error: toIpcError(err, log) };
    }
  };
}

/**
 * Whether an IPC call came from Tessera's own pages: the bundled renderer
 * (file://), or the dev server while developing.
 */
export function isTrustedUrl(url: string | undefined, devServerUrl: string | undefined): boolean {
  if (!url) return false;
  if (devServerUrl && url.startsWith(devServerUrl)) return true;
  return url.startsWith("file://");
}
