/**
 * The typed contract between the renderer (UI) and the main process.
 * The renderer can only call what is listed here: preload exposes exactly
 * these functions as `window.tessera`, and main registers one handler each.
 */
export interface TesseraApi {
  app: {
    getInfo(): Promise<AppInfo>;
  };
}

export interface AppInfo {
  name: string;
  version: string;
  platform: string;
  electron: string;
}

/** IPC channel names, kept in one place so main and preload can't drift apart. */
export const IpcChannel = {
  appGetInfo: "app:get-info",
} as const;
