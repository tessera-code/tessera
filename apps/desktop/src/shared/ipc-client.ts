import type { ErrorCode, HostKeyInfo } from "@tessera/core";
import type { IpcResult, TesseraApi, TesseraBridge } from "./ipc";

/** A failed call, as the renderer sees it. `code` says what went wrong; `message` is for the user. */
export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly detail?: string,
    readonly hostKey?: HostKeyInfo,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function unwrapResult<T>(result: IpcResult<T>): T {
  if (result.ok) return result.value;
  throw new ApiError(result.error.code, result.error.message, result.error.detail, result.error.hostKey);
}

/**
 * Turns the bridge (every call resolves to an `IpcResult`) into the plain
 * API, where calls return values and throw `ApiError` on failure.
 */
export function unwrapBridge(bridge: TesseraBridge): TesseraApi {
  const wrap = (node: object): object =>
    Object.fromEntries(
      Object.entries(node).map(([key, value]) => [
        key,
        typeof value === "function"
          ? async (...args: unknown[]) => unwrapResult(await (value as (...a: unknown[]) => Promise<IpcResult<unknown>>)(...args))
          : wrap(value as object),
      ]),
    );
  return wrap(bridge) as TesseraApi;
}
