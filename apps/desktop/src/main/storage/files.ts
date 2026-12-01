import { readFile, rename, writeFile } from "node:fs/promises";

/**
 * Writes a file so that it is either fully old or fully new, never half
 * written: the data goes to a temp file first, which then replaces the target.
 */
export async function writeFileAtomic(path: string, data: string): Promise<void> {
  const temp = `${path}.tmp`;
  await writeFile(temp, data, { encoding: "utf8", flush: true });
  await rename(temp, path);
}

/** The file's text, or `undefined` if it doesn't exist. */
export async function readFileIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** A filesystem-safe timestamp such as `2026-12-01T10-15-30-123Z`. */
export function fileStamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}
