import { unwrapBridge } from "../../shared/ipc-client";

export { ApiError } from "../../shared/ipc-client";

/** The main-process API. Calls return plain values and throw `ApiError` (with a `code`) on failure. */
export const api = unwrapBridge(window.tessera);

/** Events from the main process (see `TesseraEvents`). */
export const events = window.tesseraEvents;
