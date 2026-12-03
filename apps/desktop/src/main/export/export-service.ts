import { TesseraError, throwIfCancelled, type RecordBatch, type StreamSource } from "@tessera/core";
import type { CsvExportRequest, CsvExportResult, ExportProgress } from "../../shared/ipc";
import type { SessionManager } from "../sessions/session-manager";
import { checkCsvOptions } from "./csv";
import { writeCsv, type WriteCsvResult } from "./write-csv";

export interface ExportServiceOptions {
  sessions: Pick<SessionManager, "stream" | "cancel">;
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
 * CSV exports: a table (with the grid's filters and sort), a whole query
 * result, or rows the UI already has. The file's path always comes from a
 * save dialog, never from the UI, and only files exported here can be
 * revealed.
 */
export class ExportService {
  private readonly running = new Map<string, AbortController>();
  private readonly exported = new Set<string>();

  constructor(private readonly options: ExportServiceOptions) {}

  async csv(request: CsvExportRequest): Promise<CsvExportResult | null> {
    const { requestId, options } = request;
    const problem = checkCsvOptions(options);
    if (problem) throw new TesseraError("invalid-input", problem);
    if (this.running.has(requestId)) throw new TesseraError("invalid-input", "That request id is already in use.");

    // Registered before the save dialog, so a cancel can't arrive before the export can see it.
    const controller = new AbortController();
    this.running.set(requestId, controller);
    try {
      const path = await this.options.chooseDestination(safeFileName(request.fileName));
      if (!path) return null;
      throwIfCancelled(controller.signal);
      return await this.write(request, path, controller);
    } finally {
      this.running.delete(requestId);
    }
  }

  private async write({ requestId, source, options }: CsvExportRequest, path: string, controller: AbortController): Promise<CsvExportResult> {
    const started = performance.now();
    const interval = this.options.progressIntervalMs ?? 250;
    let last = 0;
    const onProgress = (rows: number, bytes: number) => {
      const now = performance.now();
      if (now - last < interval) return;
      last = now;
      this.options.progress({ requestId, rows, bytes });
    };
    let result: WriteCsvResult;
    if (source.kind === "rows") {
      result = await writeCsv(once({ fields: source.fields, records: source.records }), path, options, { signal: controller.signal, onProgress });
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
        (batches, signal) => writeCsv(batches, path, options, { signal: AbortSignal.any([signal, controller.signal]), onProgress }),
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

/** A file name to suggest: no folders, nothing Windows refuses, ending in .csv. */
export function safeFileName(name: string): string {
  const base = name
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/, "")
    .trim()
    .slice(0, 120);
  const stem = base.replace(/\.csv$/i, "") || "export";
  return `${stem}.csv`;
}
