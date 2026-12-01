import type { ConnectionConfig, EngineId } from "@tessera/core";

/**
 * The typed contract between the renderer (UI) and the main process.
 * The renderer can only call what is listed here: preload exposes exactly
 * these functions as `window.tessera`, and main registers one handler each.
 * Main validates every argument; nothing from the renderer is trusted.
 */
export interface TesseraApi {
  app: {
    getInfo(): Promise<AppInfo>;
  };
  connections: {
    list(): Promise<ConnectionList>;
    create(input: ConnectionInput): Promise<ConnectionSummary>;
    update(id: string, patch: ConnectionPatch): Promise<ConnectionSummary>;
    delete(id: string): Promise<void>;
  };
}

export interface AppInfo {
  name: string;
  version: string;
  platform: string;
  electron: string;
}

/**
 * A saved connection as the UI sees it. The password itself never leaves the
 * main process: the UI only learns whether one is saved.
 */
export type ConnectionSummary = Omit<ConnectionConfig, "secretRef" | "ssh"> & {
  hasPassword: boolean;
};

export interface ConnectionList {
  connections: ConnectionSummary[];
  /** False when the OS offers no secure storage; passwords then can't be saved. */
  canSavePasswords: boolean;
  /** A problem the user should know about, e.g. a damaged settings file that was set aside. */
  warning?: string;
}

export interface ConnectionInput {
  name: string;
  engine: EngineId;
  options: Record<string, string | number | boolean>;
  readOnly: boolean;
  color?: string;
  /** Stored in the OS keychain, never in the settings file. */
  password?: string;
}

/**
 * Fields left out stay as they are. For `color` and `password`, `null` clears
 * the value.
 */
export interface ConnectionPatch {
  name?: string;
  engine?: EngineId;
  options?: Record<string, string | number | boolean>;
  readOnly?: boolean;
  color?: string | null;
  password?: string | null;
}

/** IPC channel names, kept in one place so main and preload can't drift apart. */
export const IpcChannel = {
  appGetInfo: "app:get-info",
  connectionsList: "connections:list",
  connectionsCreate: "connections:create",
  connectionsUpdate: "connections:update",
  connectionsDelete: "connections:delete",
} as const;
