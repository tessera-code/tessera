import { TesseraError, throwIfCancelled, type RecordBatch, type StreamSource } from "@tessera/core";
import type { ExportOptions, ExportProgress, ExportRequest, ExportResult } from "../../shared/ipc";
import type { SessionManager } from "../sessions/session-manager";
import { checkCsvOptions } from "./csv";
import { checkSqlOptions, jsonFormat, sqlFormat } from "./formats";
import { writeCsv, writeText, writeXlsx, type WriteOptions, type WriteResult } from "./write-file";

export interface ExportServiceOptions {
  sessions: Pick<SessionManager, "stream" | "cancel" | "requirePaid">;
  /** Asks the user where to save; null when they cancel. */
  chooseDestination: (fileName: string) => Promise<string | null>;
  /** Sends progress to the UI. */
  progress: (progress: ExportProgress) => void;
  /** Shows a file in the system's file manager. */
  showInFolder: (path: string) => void;
  /** Least time between two progress events. */
  progressIntervalMs?: number;
}

/**
 * Exports, as CSV, Excel, JSON or SQL INSERT statements: a table (with the grid's filters and sort), a whole query
 * result, or rows the UI already has. The file's path always comes from a
 * save dialog, never from the UI, and only files exported here can be
 * revealed.
 */
export class ExportService {
  private readonly running = new Map<string, AbortController>();
  private readonly exported = new Set<string>();

  constructor(private readonly options: ExportServiceOptions) {}

  async start(request: ExportRequest): Promise<ExportResult | null> {
    const { requestId, options } = request;
    const problem = optionsProblem(options);
    if (problem) throw new TesseraError("invalid-input", problem);
    if (this.running.has(requestId)) throw new TesseraError("invalid-input", "That request id is already in use.");

    // Registered before the save dialog, so a cancel can't arrive before the export can see it.
    const controller = new AbortController();
    this.running.set(requestId, controller);
    try {
      await this.options.sessions.requirePaid(request.source.connectionId, "Exporting");
      throwIfCancelled(controller.signal);
      const path = await this.options.chooseDestination(safeFileName(request.fileName, extension(options)));
      if (!path) return null;
      throwIfCancelled(controller.signal);
      return await this.write(request, path, controller);
    } finally {
      this.running.delete(requestId);
    }
  }

  private async write({ requestId, source, options, fileName }: ExportRequest, path: string, controller: AbortController): Promise<ExportResult> {
    const started = performance.now();
    const interval = this.options.progressIntervalMs ?? 250;
    let last = 0;
    const onProgress = (rows: number, bytes: number) => {
      const now = performance.now();
      if (now - last < interval) return;
      last = now;
      this.options.progress({ requestId, rows, bytes });
    };
    const writeTo = (batches: AsyncIterable<RecordBatch>, signal: AbortSignal) => writeFormat(batches, path, options, fileName, { signal, onProgress });
    let result: WriteResult;
    if (source.kind === "rows") {
      result = await writeTo(once({ fields: source.fields, records: source.records }), controller.signal);
    } else {
      const streamSource: StreamSource =
        source.kind === "table"
          ? {
              kind: "read",
              target: source.target,
              ...(source.filters?.length ? { filters: source.filters } : {}),
              ...(source.sort?.length ? { sort: source.sort } : {}),
            }
          : { kind: "query", text: source.text };
      result = await this.options.sessions.stream(
        source.connectionId,
        streamSource,
        (batches, signal) => writeTo(batches, AbortSignal.any([signal, controller.signal])),
        requestId,
      );
    }
    this.exported.add(path);
    this.options.progress({ requestId, rows: result.rows, bytes: result.bytes });
    return { path, ...result, durationMs: Math.round(performance.now() - started) };
  }

  cancel(requestId: string): void {
    this.running.get(requestId)?.abort();
    this.options.sessions.cancel(requestId);
  }

  reveal(path: string): void {
    if (!this.exported.has(path)) throw new TesseraError("not-found", "Tessera only shows files it exported.");
    this.options.showInFolder(path);
  }
}

async function* once(batch: RecordBatch): AsyncGenerator<RecordBatch> {
  yield batch;
}

function optionsProblem(options: ExportOptions): string | undefined {
  if (options.format === "csv") return checkCsvOptions(options.csv);
  if (options.format === "sql") return checkSqlOptions(options.sql);
  return undefined;
}

/** The file extension for an export: JSON Lines get .jsonl. */
export function extension(options: ExportOptions): string {
  if (options.format === "json") return options.json.style === "lines" ? "jsonl" : "json";
  return options.format;
}

function writeFormat(batches: AsyncIterable<RecordBatch>, path: string, options: ExportOptions, fileName: string, writeOptions: WriteOptions): Promise<WriteResult> {
  switch (options.format) {
    case "csv":
      return writeCsv(batches, path, options.csv, writeOptions);
    case "xlsx":
      return writeXlsx(batches, path, { ...options.xlsx, sheetName: fileName }, writeOptions);
    case "json":
      return writeText(batches, path, jsonFormat(options.json), writeOptions);
    case "sql":
      return writeText(batches, path, sqlFormat(options.sql), writeOptions);
  }
}

/** A file name to suggest: no folders, nothing Windows refuses, ending in `.extension`. */
export function safeFileName(name: string, extension = "csv"): string {
  const base = name
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/, "")
    .trim()
    .slice(0, 120);
  const suffix = `.${extension}`;
  const stem = (base.toLowerCase().endsWith(suffix) ? base.slice(0, -suffix.length) : base) || "export";
  return `${stem}${suffix}`;
}
