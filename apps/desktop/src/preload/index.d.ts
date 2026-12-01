import type { TesseraApi } from "../shared/ipc";

declare global {
  interface Window {
    tessera: TesseraApi;
  }
}
