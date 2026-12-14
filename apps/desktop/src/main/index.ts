import { join } from "node:path";
import { app, BrowserWindow, dialog, shell } from "electron";
import { createRegistry } from "./adapters/registry";
import { ConnectionService } from "./connections/connection-service";
import { ExportService } from "./export/export-service";
import { chooseExportDestination, chooseImportFile } from "./files";
import { ImportService } from "./import/import-service";
import { LICENCES_ON_SALE } from "@tessera/licensing";
import { Entitlements } from "./licence/entitlements";
import { LicenceService } from "./licence/licence-service";
import { registerIpc } from "./ipc";
import { SessionManager } from "./sessions/session-manager";
import { sshTunnels } from "./sessions/tunnels";
import { electronCipher } from "./storage/electron-cipher";
import { KnownHosts } from "./storage/known-hosts";
import { SecretStore } from "./storage/secret-store";
import { SettingsStore } from "./storage/settings-store";
import electronUpdater from "electron-updater";
import { IpcChannel, type UpdateChannel } from "../shared/ipc";
import { installMenu } from "./menu";
import { parseChannel, UpdateService, type Updater } from "./updater";

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: "Tessera",
    backgroundColor: "#0f1115",
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      // The UI never gets Node or Electron APIs, only the typed bridge in preload.
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  win.once("ready-to-show", () => win.show());

  // The UI blocks unloading while it has staged edits; ask before throwing them away.
  win.webContents.on("will-prevent-unload", (event) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: "warning",
      buttons: ["Discard and close", "Keep editing"],
      defaultId: 1,
      cancelId: 1,
      message: "You have staged changes that haven't been applied.",
      detail: "Closing discards them.",
    });
    if (choice === 0) event.preventDefault();
  });

  // Links open in the system browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });

  const devServerUrl = process.env["ELECTRON_RENDERER_URL"];
  if (!app.isPackaged && devServerUrl) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

/** Loads saved settings and passwords from the user's data folder. */
async function openStores(): Promise<{ connections: ConnectionService; settings: SettingsStore; knownHosts: KnownHosts; licence: LicenceService }> {
  const dir = app.getPath("userData");
  const [settings, secrets, knownHosts, licence] = await Promise.all([
    SettingsStore.open({ dir }),
    SecretStore.open({ dir, cipher: electronCipher }),
    KnownHosts.open({ dir }),
    LicenceService.open({ dir }),
  ]);
  if (knownHosts.warning) console.warn(knownHosts.warning);
  const connections = new ConnectionService(settings, secrets);
  await connections.pruneSecrets();
  return { connections, settings, knownHosts, licence };
}

/** Updates from GitHub Releases, reported to every window. */
function createUpdates(settings: SettingsStore): UpdateService {
  return new UpdateService({
    updater: electronUpdater.autoUpdater as unknown as Updater,
    version: app.getVersion(),
    channel: {
      get: () => parseChannel(settings.get().preferences["updateChannel"]),
      set: async (channel: UpdateChannel) => {
        await settings.update((draft) => {
          draft.preferences["updateChannel"] = channel;
        });
      },
    },
    unsupported: app.isPackaged ? undefined : "Updates are off in development builds.",
    notify: (status) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IpcChannel.eventUpdateStatus, status);
    },
  });
}

/**
 * Disconnects every database before quitting, so servers don't keep
 * half-open connections. Gives up after a few seconds so quitting never hangs.
 */
function closeSessionsOnQuit(sessions: SessionManager): void {
  let closing = false;
  let closed = false;
  app.on("before-quit", (event) => {
    if (closed) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    const giveUp = new Promise((resolve) => setTimeout(resolve, 5000));
    void Promise.race([sessions.closeAll(), giveUp]).finally(() => {
      closed = true;
      app.quit();
    });
  });
}

void app.whenReady().then(async () => {
  let connections: ConnectionService;
  let settings: SettingsStore;
  let knownHosts: KnownHosts;
  let licence: LicenceService;
  try {
    ({ connections, settings, knownHosts, licence } = await openStores());
  } catch (err) {
    dialog.showErrorBox(
      "Tessera can't start",
      `Your settings could not be opened from ${app.getPath("userData")}.\n\n${String(err)}`,
    );
    app.quit();
    return;
  }

  const registry = createRegistry({ dev: !app.isPackaged });
  const entitlements = new Entitlements(licence, (config) => registry.get(config.engine), LICENCES_ON_SALE);
  const sessions = new SessionManager({ registry, connections, tunnels: sshTunnels(knownHosts), entitlements });
  const updates = createUpdates(settings);
  const exports = new ExportService({
    sessions,
    chooseDestination: chooseExportDestination,
    progress: (progress) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IpcChannel.eventExportProgress, progress);
    },
    showInFolder: (path) => shell.showItemInFolder(path),
  });
  const imports = new ImportService({
    sessions,
    chooseFile: chooseImportFile,
    progress: (progress) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IpcChannel.eventImportProgress, progress);
    },
  });
  registerIpc({ connections, sessions, registry, updates, knownHosts, exports, imports, licence });
  closeSessionsOnQuit(sessions);
  installMenu(() => {
    void updates.check();
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IpcChannel.eventShowUpdates);
  });
  createWindow();
  updates.start();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
