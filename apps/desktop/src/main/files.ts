import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, dialog, type FileFilter } from "electron";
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

/**
 * Asks where to save a picture, suggesting `fileName` in the Documents
 * folder, and writes `data` (SVG text or PNG bytes) there. The file type
 * follows `fileName`'s extension. Null when the user cancels.
 */
export async function saveImage(fileName: string, data: string | Uint8Array): Promise<string | null> {
  const png = fileName.toLowerCase().endsWith(".png");
  const parent = BrowserWindow.getFocusedWindow();
  const dialogOptions = {
    title: png ? "Export as PNG" : "Export as SVG",
    buttonLabel: "Export",
    defaultPath: join(app.getPath("documents"), fileName),
    filters: [png ? { name: "PNG images", extensions: ["png"] } : { name: "SVG images", extensions: ["svg"] }],
    properties: ["createDirectory" as const, "showOverwriteConfirmation" as const],
  };
  const result = parent ? await dialog.showSaveDialog(parent, dialogOptions) : await dialog.showSaveDialog(dialogOptions);
  if (result.canceled || !result.filePath) return null;
  try {
    await writeFile(result.filePath, data);
  } catch (err) {
    throw new TesseraError("permission-denied", `Couldn't save ${result.filePath}.`, { detail: (err as Error).message, cause: err });
  }
  return result.filePath;
}

/** Asks where to save an export, suggesting `fileName` in the Documents folder. Null when the user cancels. */
export async function chooseExportDestination(fileName: string): Promise<string | null> {
  const parent = BrowserWindow.getFocusedWindow();
  const dialogOptions = {
    title: "Export as CSV",
    buttonLabel: "Export",
    defaultPath: join(app.getPath("documents"), fileName),
    filters: [
      { name: "CSV files", extensions: ["csv"] },
      { name: "All files", extensions: ["*"] },
    ],
    properties: ["createDirectory" as const, "showOverwriteConfirmation" as const],
  };
  const result = parent ? await dialog.showSaveDialog(parent, dialogOptions) : await dialog.showSaveDialog(dialogOptions);
  return result.canceled || !result.filePath ? null : result.filePath;
}

/** Asks for a file to import: CSV, Excel or JSON. Null when the user cancels. */
export async function chooseImportFile(): Promise<string | null> {
  return chooseFile({
    title: "Import data",
    filters: [
      { name: "Data files", extensions: ["csv", "tsv", "txt", "xlsx", "xlsm", "json", "jsonl", "ndjson"] },
      { name: "CSV files", extensions: ["csv", "tsv", "txt"] },
      { name: "Excel workbooks", extensions: ["xlsx", "xlsm"] },
      { name: "JSON files", extensions: ["json", "jsonl", "ndjson"] },
    ],
  });
}
