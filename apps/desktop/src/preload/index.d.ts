import type { TesseraBridge, TesseraEvents } from "../shared/ipc";

declare global {
  interface Window {
    /** Raw bridge from preload. UI code should use `api` from `src/renderer/src/api.ts`. */
    tessera: TesseraBridge;
    /** Events from main. UI code should use `events` from `src/renderer/src/api.ts`. */
    tesseraEvents: TesseraEvents;
  }
}
