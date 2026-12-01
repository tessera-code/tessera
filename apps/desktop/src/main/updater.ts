import { app } from "electron";
import electronUpdater from "electron-updater";

const { autoUpdater } = electronUpdater;

/**
 * Checks GitHub Releases for a newer version, downloads it in the background
 * and installs it when the app quits. electron-updater verifies the download's
 * signature before installing. Skipped in development, where there is nothing
 * to update.
 */
export function initAutoUpdates(): void {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.checkForUpdatesAndNotify().catch((err: unknown) => {
    // An update check must never stop the app from working, e.g. when offline.
    console.error("Update check failed:", err);
  });
}
