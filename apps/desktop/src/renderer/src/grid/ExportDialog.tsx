import { useEffect, useRef, useState } from "react";
import type { CsvExportResult, CsvOptions, ExportSource, IpcError } from "../../../shared/ipc";
import { api, events } from "../api";
import { Alert } from "../connections/ConnectionForm";
import { toIpcError } from "../connections/useConnections";
import { Button, Dialog, Spinner } from "../components/ui";
import { DELIMITERS, ENCODINGS, formatBytes, loadCsvOptions, nullTextProblem, progressFraction, progressText, saveCsvOptions } from "./export-model";

/** One thing the dialog can export, e.g. "Rows shown" or "All rows". */
export interface ExportChoice {
  label: string;
  description?: string;
  source: ExportSource;
  /** Roughly how many rows, for the progress bar (a table's estimate). */
  approximateRows?: number | undefined;
}

type Phase =
  | { phase: "options"; error?: IpcError }
  | { phase: "running"; requestId: string; rows: number; bytes: number }
  | { phase: "done"; result: CsvExportResult };

const inputClass = "w-full rounded-md border border-border bg-bg px-3 py-1.5 text-sm outline-none focus:border-accent";

/**
 * Exports to CSV: options first (remembered for next time), then the save
 * dialog, then progress with Cancel. The file is written by the main
 * process, streaming from the database, so any number of rows works.
 */
export function ExportDialog({ title, fileName, choices, onClose }: { title: string; fileName: string; choices: ExportChoice[]; onClose: () => void }) {
  const [options, setOptions] = useState<CsvOptions>(loadCsvOptions);
  const [choice, setChoice] = useState(0);
  const [state, setState] = useState<Phase>({ phase: "options" });
  const requestId = state.phase === "running" ? state.requestId : undefined;
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );

  useEffect(() => {
    if (!requestId) return;
    return events.onExportProgress((p) => {
      if (p.requestId === requestId) setState((s) => (s.phase === "running" && s.requestId === requestId ? { ...s, rows: p.rows, bytes: p.bytes } : s));
    });
  }, [requestId]);

  const problem = nullTextProblem(options);
  const selected = choices[choice] ?? choices[0]!;

  const start = async () => {
    if (problem) return;
    saveCsvOptions(options);
    const id = crypto.randomUUID();
    setState({ phase: "running", requestId: id, rows: 0, bytes: 0 });
    try {
      const result = await api.exports.csv({ requestId: id, source: selected.source, options, fileName });
      if (!live.current) return;
      setState(result ? { phase: "done", result } : { phase: "options" });
    } catch (err) {
      if (live.current) setState({ phase: "options", error: toIpcError(err) });
    }
  };

  const cancel = () => {
    if (requestId) void api.exports.cancel(requestId).catch(() => undefined);
  };

  if (state.phase === "done") {
    const { result } = state;
    return (
      <Dialog title="Export finished" onClose={onClose}>
        <p className="text-sm">
          {result.rows.toLocaleString()} {result.rows === 1 ? "row" : "rows"} ({formatBytes(result.bytes)}) saved to
        </p>
        <p className="mt-1 break-all rounded-md border border-border bg-bg px-3 py-2 font-mono text-xs">{result.path}</p>
        {result.skippedFields.length > 0 && (
          <Alert tone="warning" title={`${result.skippedFields.length === 1 ? "One field" : `${result.skippedFields.length} fields`} only appeared after the first rows, so ${result.skippedFields.length === 1 ? "it isn't" : "they aren't"} in the file.`}>
            {result.skippedFields.join(", ")}
          </Alert>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={() => void api.exports.reveal(result.path).catch(() => undefined)}>Show in folder</Button>
          <Button variant="primary" autoFocus onClick={onClose}>
            Close
          </Button>
        </div>
      </Dialog>
    );
  }

  if (state.phase === "running") {
    const fraction = progressFraction(state.rows, selected.approximateRows);
    return (
      // Escape doesn't close it: the export runs on until it's cancelled.
      <Dialog title="Exporting…" onClose={() => undefined}>
        <div className="flex items-center gap-2 text-sm">
          <Spinner className="text-muted" />
          <span aria-live="polite">{state.rows === 0 ? "Starting…" : progressText(state.rows, state.bytes, selected.approximateRows)}</span>
        </div>
        <div
          role="progressbar"
          aria-label="Export progress"
          aria-valuemin={0}
          aria-valuemax={100}
          {...(fraction === undefined ? {} : { "aria-valuenow": Math.round(fraction * 100) })}
          className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/10"
        >
          <div className={`h-full rounded-full bg-accent transition-[width] ${fraction === undefined ? "w-1/3 animate-pulse" : ""}`} style={fraction === undefined ? undefined : { width: `${fraction * 100}%` }} />
        </div>
        <p className="mt-3 text-xs text-muted">Rows are written as they arrive, so large exports don't fill up memory. Cancelling leaves no partial file.</p>
        <div className="mt-5 flex justify-end">
          <Button variant="danger" onClick={cancel}>
            Cancel export
          </Button>
        </div>
      </Dialog>
    );
  }

  const set = <K extends keyof CsvOptions>(key: K, value: CsvOptions[K]) => setOptions((o) => ({ ...o, [key]: value }));
  const error = state.error;

  return (
    <Dialog title={title} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
        {choices.length > 1 && (
          <fieldset>
            <legend className="mb-1.5 text-sm font-medium">Rows</legend>
            <div className="space-y-2">
              {choices.map((c, i) => (
                <label key={c.label} className="flex items-start gap-2 text-sm">
                  <input type="radio" name="export-rows" className="mt-0.5 accent-accent" checked={choice === i} onChange={() => setChoice(i)} />
                  <span>
                    {c.label}
                    {c.description && <span className="block text-xs text-muted">{c.description}</span>}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {choices.length === 1 && selected.description && <p className="text-sm text-muted">{selected.description}</p>}

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="export-delimiter" className="mb-1.5 block text-sm font-medium">
              Delimiter
            </label>
            <select id="export-delimiter" className={inputClass} value={options.delimiter} onChange={(e) => set("delimiter", e.target.value as CsvOptions["delimiter"])}>
              {DELIMITERS.map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="export-null" className="mb-1.5 block text-sm font-medium">
              NULL as
            </label>
            <input
              id="export-null"
              className={`${inputClass} font-mono ${problem ? "border-danger" : ""}`}
              value={options.nullText}
              placeholder="(empty)"
              spellCheck={false}
              maxLength={20}
              aria-invalid={problem ? true : undefined}
              aria-describedby="export-null-help"
              onChange={(e) => set("nullText", e.target.value)}
            />
          </div>
        </div>
        <p id="export-null-help" className={`-mt-2 text-xs ${problem ? "text-danger" : "text-muted"}`}>
          {problem ?? "A value that reads the same as NULL is quoted, so the two stay apart."}
        </p>

        <div>
          <label htmlFor="export-encoding" className="mb-1.5 block text-sm font-medium">
            Encoding
          </label>
          <select id="export-encoding" className={inputClass} value={options.encoding} onChange={(e) => set("encoding", e.target.value as CsvOptions["encoding"])}>
            {ENCODINGS.map((enc) => (
              <option key={enc.value} value={enc.value}>
                {enc.label}
              </option>
            ))}
          </select>
          {options.encoding === "latin1" && <p className="mt-1 text-xs text-muted">Characters Latin-1 can't hold are written as “?”.</p>}
        </div>

        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="accent-accent" checked={options.header} onChange={(e) => set("header", e.target.checked)} />
          First row has the column names
        </label>

        {error &&
          (error.code === "cancelled" ? (
            <Alert tone="warning" title="The export was cancelled. Nothing was saved." />
          ) : (
            <Alert tone="danger" title={error.message}>
              {error.detail}
            </Alert>
          ))}

        <div className="flex justify-end gap-2 pt-1">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" autoFocus disabled={!!problem}>
            Export…
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
