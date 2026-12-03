import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { rename, unlink } from "node:fs/promises";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import { CancelledError, TesseraError, throwIfCancelled, type RecordBatch } from "@tessera/core";
import type { CsvOptions } from "../../shared/ipc";
import { csvLine, encode, preamble } from "./csv";

export interface WriteCsvOptions {
  signal?: AbortSignal | undefined;
  /** Called after each batch is written. */
  onProgress?: ((rows: number, bytes: number) => void) | undefined;
}

export interface WriteCsvResult {
  rows: number;
  bytes: number;
  skippedFields: string[];
}

/**
 * Writes `batches` to `path` as CSV. Only one batch is held at a time, and
 * each waits until the disk has taken the one before, so memory use stays
 * flat however many rows there are.
 *
 * The file is written next to `path` under a temporary name and renamed when
 * complete; on failure or cancellation it is removed, and an existing file
 * at `path` is left as it was.
 *
 * The columns are those of the first batch. Fields that only appear later,
 * in schemaless stores, are listed in `skippedFields`.
 */
export async function writeCsv(batches: AsyncIterable<RecordBatch>, path: string, options: CsvOptions, { signal, onProgress }: WriteCsvOptions = {}): Promise<WriteCsvResult> {
  throwIfCancelled(signal);
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString("hex")}.part`);
  let out: WriteStream;
  // A write can fail while no one is waiting on the stream (e.g. the disk fills up between batches).
  let failure: Error | undefined;
  try {
    out = createWriteStream(temp, { flags: "wx" });
    out.on("error", (err) => (failure ??= err));
    await once(out, "open");
  } catch (err) {
    throw fileError(err, path);
  }

  let rows = 0;
  let bytes = 0;
  const skipped = new Set<string>();

  const write = async (text: string, first = false) => {
    const chunk = first ? Buffer.concat([preamble(options.encoding), encode(text, options.encoding)]) : encode(text, options.encoding);
    bytes += chunk.length;
    if (failure) throw failure;
    if (!out.write(chunk)) await once(out, "drain");
  };
  try {
    let columns: string[] | undefined;
    let named: Set<string> | undefined;
    for await (const batch of batches) {
      throwIfCancelled(signal);
      if (!columns) {
        columns = batch.fields.map((f) => f.name);
        named = new Set(columns);
        await write(options.header && columns.length > 0 ? csvLine(columns, options) : "", true);
      }
      for (const f of batch.fields) if (!named!.has(f.name)) skipped.add(f.name);
      let text = "";
      for (const record of batch.records)
        text += csvLine(
          columns.map((c) => record[c]),
          options,
        );
      rows += batch.records.length;
      await write(text);
      onProgress?.(rows, bytes);
    }
    if (!columns) await write("", true);
    throwIfCancelled(signal);
    out.end();
    await once(out, "finish");
    throwIfCancelled(signal);
    await rename(temp, path);
  } catch (err) {
    out.destroy();
    await unlink(temp).catch(() => undefined);
    if (err instanceof TesseraError) throw err;
    if (signal?.aborted) throw new CancelledError();
    if (isFileError(err)) throw fileError(err, path);
    throw err;
  }
  return { rows, bytes, skippedFields: [...skipped] };
}

function isFileError(err: unknown): err is NodeJS.ErrnoException {
  return typeof (err as NodeJS.ErrnoException | undefined)?.code === "string" && typeof (err as NodeJS.ErrnoException).syscall === "string";
}

function fileError(err: unknown, path: string): TesseraError {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const message =
    code === "ENOSPC"
      ? `There isn't enough disk space to save ${path}.`
      : code === "EBUSY" || code === "EPERM"
        ? `Couldn't save ${path}. If it's open in another program, close it and try again.`
        : code === "EACCES" || code === "EROFS"
          ? `Tessera isn't allowed to save files in ${dirname(path)}.`
          : `Couldn't save ${path}.`;
  return new TesseraError(code === "ENOSPC" ? "internal" : "permission-denied", message, { detail: (err as Error).message, cause: err });
}
