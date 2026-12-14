import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { COLUMN_KINDS, TesseraError, throwIfCancelled, type ColumnKind, type DataRecord, type ObjectRef } from "@tessera/core";
import type { ImportFileOptions, ImportFormat, ImportPreview, ImportProgress, ImportRequest, ImportResult } from "../../shared/ipc";
import type { SessionManager } from "../sessions/session-manager";
import { formatOf, openFile, type RawRow } from "./read-file";
import { cellKind, columnKind, convertCell, displayCell, ValueProblem, type Cell } from "./values";

export interface ImportServiceOptions {
  sessions: Pick<SessionManager, "insert" | "createTable" | "requirePaid">;
  /** Asks the user for a file to import; null when they cancel. */
  chooseFile: () => Promise<string | null>;
  /** Sends progress to the UI. */
  progress: (progress: ImportProgress) => void;
  /** Least time between two progress events. */
  progressIntervalMs?: number;
  /** Rows read to guess each column's kind. */
  sampleRows?: number;
  /** Rows a preview shows. */
  shownRows?: number;
}

interface ChosenFile {
  path: string;
  name: string;
  format: ImportFormat;
  size: number;
  /** How it was last previewed: imports read it the same way. */
  preview?: { options: ImportFileOptions; columns: string[] };
}

/** Files kept for a later preview or import; older ones are forgotten. */
const MAX_FILES = 20;
/** Values bound per insert: rows per batch is this over the number of columns, at most MAX_BATCH. */
const VALUES_PER_BATCH = 20_000;
const MAX_BATCH = 5_000;

/**
 * Imports CSV, Excel and JSON files into tables. The file's path always
 * comes from an open dialog, never from the UI, which names a file by the
 * id `choose` gave it. Files stream through, so their size doesn't matter.
 */
export class ImportService {
  private readonly files = new Map<string, ChosenFile>();
  private readonly running = new Map<string, AbortController>();

  constructor(private readonly options: ImportServiceOptions) {}

  async choose(): Promise<ImportPreview | null> {
    const path = await this.options.chooseFile();
    if (!path) return null;
    const format = formatOf(path);
    const { size } = await stat(path);
    const fileId = randomUUID();
    this.files.set(fileId, { path, name: basename(path), format, size });
    while (this.files.size > MAX_FILES) this.files.delete(this.files.keys().next().value!);
    return this.preview(fileId, { header: true });
  }

  async preview(fileId: string, options: ImportFileOptions): Promise<ImportPreview> {
    const file = this.file(fileId);
    const sampleRows = this.options.sampleRows ?? 1000;
    const shownRows = this.options.shownRows ?? 50;
    const opened = openFile(file.path, file.format, file.size, options);
    const tabular = file.format !== "json";
    let header: string[] | undefined;
    const sample: RawRow[] = [];
    let complete = true;
    for await (const row of opened.rows) {
      if (isBlank(row)) continue;
      if (tabular && options.header && header === undefined) {
        header = (row as Cell[]).map((cell) => displayCell(cell) ?? "");
        continue;
      }
      if (sample.length === sampleRows) {
        complete = false;
        break;
      }
      sample.push(row);
    }

    const names = tabular ? columnNames(header ?? [], Math.max(header?.length ?? 0, ...sample.map((r) => (r as Cell[]).length))) : jsonFields(sample);
    if (names.length === 0) throw new TesseraError("invalid-input", "There's nothing to import: the file has no columns.");
    const cellOf = (row: RawRow, i: number): Cell => ((Array.isArray(row) ? row[i] : row[names[i]!]) ?? null) as Cell;
    const columns = names.map((name, i) => {
      const kinds = new Set<ColumnKind>();
      for (const row of sample) {
        const kind = cellKind(cellOf(row, i));
        if (kind) kinds.add(kind);
      }
      return { name, kind: columnKind(kinds) };
    });
    const resolved = opened.resolved();
    const read: ImportFileOptions = {
      header: tabular ? options.header : true,
      ...(resolved.delimiter !== undefined ? { delimiter: resolved.delimiter } : {}),
      ...(resolved.sheet !== undefined ? { sheet: resolved.sheet } : {}),
    };
    file.preview = { options: read, columns: names };
    return {
      fileId,
      fileName: file.name,
      format: file.format,
      size: file.size,
      options: read,
      ...(resolved.sheets ? { sheets: resolved.sheets } : {}),
      columns,
      rows: sample.slice(0, shownRows).map((row) => names.map((_, i) => displayCell(cellOf(row, i)))),
      sampled: sample.length,
      complete,
    };
  }

  async start(request: ImportRequest): Promise<ImportResult> {
    const { requestId, connectionId, destination } = request;
    const file = this.file(request.fileId);
    const names = checkRequest(request, file);
    if (this.running.has(requestId)) throw new TesseraError("invalid-input", "That request id is already in use.");
    const controller = new AbortController();
    this.running.set(requestId, controller);
    const started = performance.now();
    try {
      await this.options.sessions.requirePaid(connectionId, "Importing files");
      throwIfCancelled(controller.signal);
      let target: ObjectRef;
      if (destination.kind === "new") {
        const columns = request.columns.map((c) => ({ name: c.target, type: c.type ?? "" }));
        target = await this.options.sessions.createTable(connectionId, destination.parent, destination.name, columns);
      } else {
        target = destination.target;
      }
      const created = destination.kind === "new";
      const rows = await this.copy(request, file, names, target, created, controller.signal);
      return { target, rows, created, durationMs: Math.round(performance.now() - started) };
    } finally {
      this.running.delete(requestId);
    }
  }

  cancel(requestId: string): void {
    this.running.get(requestId)?.abort();
  }

  private async copy(request: ImportRequest, file: ChosenFile, names: string[], target: ObjectRef, created: boolean, signal: AbortSignal): Promise<number> {
    const { requestId, connectionId, columns, options } = request;
    const tabular = file.format !== "json";
    const batchSize = Math.max(1, Math.min(MAX_BATCH, Math.floor(VALUES_PER_BATCH / columns.length)));
    const opened = openFile(file.path, file.format, file.size, options, signal);
    const interval = this.options.progressIntervalMs ?? 250;
    let last = 0;
    let imported = 0;
    let batch: DataRecord[] = [];
    const report = (force = false) => {
      const now = performance.now();
      if (!force && now - last < interval) return;
      last = now;
      const { bytes, total } = opened.progress();
      this.options.progress({ requestId, rows: imported, bytes, totalBytes: total });
    };
    const flush = async () => {
      if (batch.length === 0) return;
      try {
        await this.options.sessions.insert(connectionId, target, batch);
      } catch (err) {
        const rows = `${(imported + 1).toLocaleString("en-US")}–${(imported + batch.length).toLocaleString("en-US")}`;
        throw withContext(err, `Rows ${rows} couldn't be imported:`, sofar(imported, target, created, "them"));
      }
      imported += batch.length;
      batch = [];
      report();
    };

    let skipHeader = tabular && options.header;
    let row = 0;
    try {
      for await (const raw of opened.rows) {
        throwIfCancelled(signal);
        if (isBlank(raw)) continue;
        if (skipHeader) {
          skipHeader = false;
          continue;
        }
        row++;
        const record: DataRecord = {};
        for (const column of columns) {
          const cell = ((Array.isArray(raw) ? raw[column.source] : raw[names[column.source]!]) ?? null) as Cell;
          try {
            record[column.target] = convertCell(cell, column.kind);
          } catch (err) {
            if (!(err instanceof ValueProblem)) throw err;
            // Everything before the bad row goes in, so the message can say where the table stops.
            await flush();
            throw new TesseraError(
              "invalid-input",
              `Row ${row}, column "${names[column.source]}": ${quoted(cell)} ${err.problem}. ${sofar(imported, target, created, "it")}`,
            );
          }
        }
        batch.push(record);
        if (batch.length >= batchSize) await flush();
      }
      await flush();
    } finally {
      report(true);
    }
    return imported;
  }

  private file(fileId: string): ChosenFile {
    const file = this.files.get(fileId);
    if (!file) throw new TesseraError("not-found", "Choose the file again: Tessera no longer has it open.");
    return file;
  }
}

/** Checks a request against the file's last preview; returns the preview's column names. */
function checkRequest(request: ImportRequest, file: ChosenFile): string[] {
  const preview = file.preview;
  if (!preview || !sameOptions(preview.options, request.options)) {
    throw new TesseraError("invalid-input", "The file was previewed with other options. Preview it again before importing.");
  }
  if (request.columns.length === 0) throw new TesseraError("invalid-input", "Choose at least one column to import.");
  const targets = new Set<string>();
  for (const column of request.columns) {
    if (!Number.isInteger(column.source) || column.source < 0 || column.source >= preview.columns.length) {
      throw new TesseraError("invalid-input", "A column to import isn't in the file.");
    }
    if (!COLUMN_KINDS.includes(column.kind)) throw new TesseraError("invalid-input", `Unknown kind of value "${column.kind}".`);
    const folded = column.target.toLowerCase();
    if (targets.has(folded)) throw new TesseraError("invalid-input", `Two columns go into "${column.target}".`);
    targets.add(folded);
  }
  return preview.columns;
}

function sameOptions(a: ImportFileOptions, b: ImportFileOptions): boolean {
  return a.header === b.header && a.delimiter === b.delimiter && a.sheet === b.sheet;
}

/** Column names from a header row: blanks become column_N, and repeats get _2, _3, … */
export function columnNames(header: readonly string[], width: number): string[] {
  const names: string[] = [];
  const used = new Set<string>();
  for (let i = 0; i < width; i++) {
    const base = (header[i] ?? "").trim().replace(/\s+/g, " ").slice(0, 120) || `column_${i + 1}`;
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}_${n}`;
    used.add(name.toLowerCase());
    names.push(name);
  }
  return names;
}

/** The fields of JSON records, in the order they first appear. */
export function jsonFields(records: readonly RawRow[]): string[] {
  const fields = new Set<string>();
  for (const record of records) for (const key of Object.keys(record)) fields.add(key);
  return [...fields];
}

function isBlank(row: RawRow): boolean {
  return Array.isArray(row) && row.every((cell) => cell === null || cell === undefined || cell === "");
}

function quoted(cell: Cell): string {
  const text = displayCell(cell) ?? "";
  return JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}…` : text);
}

/** What is in the table after a failure: the rows before the one (or the batch) that failed. */
function sofar(imported: number, target: ObjectRef, created: boolean, failed: "it" | "them"): string {
  const table = target.path.at(-1);
  const made = created ? `The table "${table}" was made` : "";
  if (imported === 0) return created ? `${made}, but no rows were imported.` : "No rows were imported.";
  const rows = `${imported.toLocaleString("en-US")} row${imported === 1 ? "" : "s"}`;
  return created ? `${made}, and the ${rows} before ${failed} were imported into it.` : `The ${rows} before ${failed} were imported.`;
}

function withContext(err: unknown, what: string, after: string): unknown {
  if (!(err instanceof TesseraError) || err.code === "cancelled") return err;
  return new TesseraError(err.code, `${what} ${err.message} ${after}`, {
    ...(err.detail !== undefined ? { detail: err.detail } : {}),
    cause: err,
  });
}
