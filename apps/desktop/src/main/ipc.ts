import { app, ipcMain, type IpcMainInvokeEvent } from "electron";
import { IpcChannel, type AppInfo } from "../shared/ipc";
import type { ConnectionService } from "./connections/connection-service";

/**
 * Only Tessera's own pages may call into the main process: the bundled
 * renderer, or the dev server while developing.
 */
function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  const url = event.senderFrame?.url;
  if (!url) return false;
  const devServerUrl = process.env["ELECTRON_RENDERER_URL"];
  if (!app.isPackaged && devServerUrl && url.startsWith(devServerUrl)) return true;
  return url.startsWith("file://");
}

function handle(channel: string, handler: (...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args: unknown[]) => {
    if (!isTrustedSender(event)) throw new Error("Blocked a call from an untrusted page.");
    return handler(...args);
  });
}

export function registerIpc(connections: ConnectionService): void {
  handle(
    IpcChannel.appGetInfo,
    (): AppInfo => ({
      name: app.getName(),
      version: app.getVersion(),
      platform: process.platform,
      electron: process.versions.electron,
    }),
  );

  handle(IpcChannel.connectionsList, () => connections.list());
  handle(IpcChannel.connectionsCreate, (input) => connections.create(input));
  handle(IpcChannel.connectionsUpdate, (id, patch) => connections.update(id, patch));
  handle(IpcChannel.connectionsDelete, (id) => connections.delete(id));
}
