import type { TesseraBridge } from "../shared/ipc";

declare global {
  interface Window {
    /** Raw bridge from preload. UI code should use `api` from `src/renderer/src/api.ts`. */
    tessera: TesseraBridge;
  }
}
