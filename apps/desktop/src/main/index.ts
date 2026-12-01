import { join } from "node:path";
import { app, BrowserWindow, dialog, shell } from "electron";
import { ConnectionService } from "./connections/connection-service";
import { registerIpc } from "./ipc";
import { electronCipher } from "./storage/electron-cipher";
import { SecretStore } from "./storage/secret-store";
import { SettingsStore } from "./storage/settings-store";
import { initAutoUpdates } from "./updater";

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
async function openStores(): Promise<ConnectionService> {
  const dir = app.getPath("userData");
  const [settings, secrets] = await Promise.all([
    SettingsStore.open({ dir }),
    SecretStore.open({ dir, cipher: electronCipher }),
  ]);
  const connections = new ConnectionService(settings, secrets);
  await connections.pruneSecrets();
  return connections;
}

void app.whenReady().then(async () => {
  let connections: ConnectionService;
  try {
    connections = await openStores();
  } catch (err) {
    dialog.showErrorBox(
      "Tessera can't start",
      `Your settings could not be opened from ${app.getPath("userData")}.\n\n${String(err)}`,
    );
    app.quit();
    return;
  }

  registerIpc(connections);
  createWindow();
  initAutoUpdates();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
