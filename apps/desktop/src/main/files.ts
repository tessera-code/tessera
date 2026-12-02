import { writeFile } from "node:fs/promises";
import { BrowserWindow, dialog, type FileFilter } from "electron";
import { TesseraError } from "@tessera/core";
import type { CreatedFile, FilePickerOptions } from "../shared/ipc";

/**
 * Native file dialogs for file connection fields (e.g. a SQLite database).
 * The renderer never passes a path in: every path comes from a dialog the
 * user answered, so it can't make the app read or create other files.
 */

function filters(options: FilePickerOptions): FileFilter[] | undefined {
  return options.filters?.map((f) => ({ name: f.name, extensions: f.extensions }));
}

export async function chooseFile(options: FilePickerOptions): Promise<string | null> {
  const parent = BrowserWindow.getFocusedWindow();
  const dialogOptions = { title: options.title ?? "Choose a file", properties: ["openFile" as const], filters: filters(options) ?? [] };
  const result = parent ? await dialog.showOpenDialog(parent, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

export async function createFile(options: FilePickerOptions): Promise<CreatedFile | null> {
  const parent = BrowserWindow.getFocusedWindow();
  const dialogOptions = {
    title: options.title ?? "Create a file",
    buttonLabel: "Create",
    filters: filters(options) ?? [],
    properties: ["createDirectory" as const, "showOverwriteConfirmation" as const],
    ...(options.defaultName ? { defaultPath: options.defaultName } : {}),
  };
  const result = parent ? await dialog.showSaveDialog(parent, dialogOptions) : await dialog.showSaveDialog(dialogOptions);
  if (result.canceled || !result.filePath) return null;
  try {
    // "wx": never truncate a file that is already there, even after "Replace?" in the dialog.
    await writeFile(result.filePath, "", { flag: "wx" });
    return { path: result.filePath, existed: false };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return { path: result.filePath, existed: true };
    throw new TesseraError("permission-denied", `Couldn't create ${result.filePath}.`, { detail: (err as Error).message, cause: err });
  }
}
