import { useEffect, useRef, useState } from "react";
import type { AdapterCapabilities, FieldInfo, ObjectRef } from "@tessera/core";
import type { ImportFileOptions, ImportPreview, ImportResult, IpcError } from "../../../shared/ipc";
import { api, events } from "../api";
import { Alert } from "../connections/ConnectionForm";
import { toIpcError } from "../connections/useConnections";
import { Button, Dialog, Spinner } from "../components/ui";
import { formatBytes } from "../grid/export-model";
import {
  importFraction,
  importProgressText,
  importRequest,
  kindFor,
  KINDS,
  planExisting,
  planNewTable,
  planProblem,
  sampleText,
  SEPARATORS,
  tableNameFor,
  tableWord,
  type ColumnPlan,
  type ImportInto,
} from "./import-model";

type Step =
  | { step: "file" }
  | { step: "columns" }
  | { step: "running"; requestId: string; rows: number; bytes: number; totalBytes: number }
  | { step: "done"; result: ImportResult }
  | { step: "cancelled"; rows: number; target: ObjectRef | undefined };

const inputClass = "w-full rounded-md border border-border bg-bg px-2 py-1 text-sm outline-none focus:border-accent";
const FORMAT_NAMES = { csv: "CSV", xlsx: "Excel", json: "JSON" } as const;

/**
 * The import wizard: choose a CSV, Excel or JSON file and check how it
 * reads, then say where each column goes (naming the columns of a new
 * table, or matching them to an existing table's), then import with
 * progress and Cancel. The main process reads the file and inserts the
 * rows in batches, so files of any size work.
 */
export function ImportDialog({
  connectionId,
  capabilities,
  into,
  placeName,
  onClose,
  onOpen,
  onTableMade,
}: {
  connectionId: string;
  capabilities: AdapterCapabilities | undefined;
  into: ImportInto;
  /** The table, or the schema or database a new table goes in, as the user knows it. */
  placeName: string;
  onClose: () => void;
  /** Opens the table the rows went into. */
  onOpen: (target: ObjectRef) => void;
  /** A new table was made (even if the import then failed): the tree should show it. */
  onTableMade: (parent: ObjectRef) => void;
}) {
  const [step, setStep] = useState<Step>({ step: "file" });
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<IpcError | null>(null);
  const [tableName, setTableName] = useState("");
  const [plan, setPlan] = useState<ColumnPlan[]>([]);
  const [fields, setFields] = useState<FieldInfo[] | null>(null);
  const live = useRef(true);
  const chosenOnce = useRef(false);
  const types = capabilities?.tableCreation?.types;
  const needsTypes = into.kind === "new" && types !== undefined;
  const word = tableWord(capabilities);
  const requestId = step.step === "running" ? step.requestId : undefined;

  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );

  // An existing table's columns, to match the file's to.
  useEffect(() => {
    if (into.kind !== "existing") return;
    api.db.describe(connectionId, into.target).then(
      (info) => live.current && setFields(info.fields),
      (err) => live.current && setError(toIpcError(err)),
    );
  }, [connectionId, into]);

  useEffect(() => {
    if (!requestId) return;
    return events.onImportProgress((p) => {
      if (p.requestId === requestId) setStep((s) => (s.step === "running" && s.requestId === requestId ? { ...s, rows: p.rows, bytes: p.bytes, totalBytes: p.totalBytes } : s));
    });
  }, [requestId]);

  const run = async (work: () => Promise<ImportPreview | null>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await work();
      if (!live.current || !next) return;
      setPreview(next);
      if (!preview || next.fileId !== preview.fileId) setTableName(tableNameFor(next.fileName));
    } catch (err) {
      if (live.current) setError(toIpcError(err));
    } finally {
      if (live.current) setBusy(false);
    }
  };
  const choose = () => run(() => api.imports.choose());
  const reread = (options: ImportFileOptions) => {
    if (preview) void run(() => api.imports.preview(preview.fileId, options));
  };

  // Ask for the file straight away: that's the first thing anyone does here.
  useEffect(() => {
    if (chosenOnce.current) return;
    chosenOnce.current = true;
    void choose();
  }, []);

  const next = () => {
    if (!preview) return;
    setError(null);
    setPlan(into.kind === "new" ? planNewTable(preview, types) : planExisting(preview, fields ?? []));
    setStep({ step: "columns" });
  };

  const problem = step.step === "columns" ? planProblem(into, tableName, plan, needsTypes) : undefined;

  const start = async () => {
    if (!preview || problem) return;
    const id = crypto.randomUUID();
    setError(null);
    setStep({ step: "running", requestId: id, rows: 0, bytes: 0, totalBytes: preview.size });
    try {
      const result = await api.imports.start(importRequest(id, connectionId, preview, into, tableName, plan, needsTypes));
      if (into.kind === "new") onTableMade(into.parent);
      if (live.current) setStep({ step: "done", result });
    } catch (err) {
      const failure = toIpcError(err);
      // A new table may have been made before the failure.
      if (into.kind === "new") onTableMade(into.parent);
      if (!live.current) return;
      if (failure.code === "cancelled") {
        setStep((s) => ({
          step: "cancelled",
          rows: s.step === "running" ? s.rows : 0,
          target: into.kind === "existing" ? into.target : { path: [...into.parent.path, tableName.trim()], kind: capabilities?.model === "document" ? "collection" : "table" },
        }));
      } else {
        setError(failure);
        setStep({ step: "columns" });
      }
    }
  };

  const cancel = () => {
    if (requestId) void api.imports.cancel(requestId).catch(() => undefined);
  };

  const title = into.kind === "new" ? `Import into a new ${word} in ${placeName}` : `Import into ${placeName}`;

  if (step.step === "done" || step.step === "cancelled") {
    const target = step.step === "done" ? step.result.target : step.target;
    const rows = step.step === "done" ? step.result.rows : step.rows;
    const count = `${rows.toLocaleString()} ${rows === 1 ? "row" : "rows"}`;
    return (
      <Dialog title={step.step === "done" ? "Import finished" : "Import cancelled"} onClose={onClose}>
        <p className="text-sm">
          {step.step === "done"
            ? `${count} imported into ${target?.path.at(-1)} in ${(step.result.durationMs / 1000).toFixed(1)} s.`
            : `${count} had been imported when you cancelled. They stay in the ${word}.`}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          {target && (
            <Button
              onClick={() => {
                onOpen(target);
                onClose();
              }}
            >
              Open {word}
            </Button>
          )}
          <Button variant="primary" autoFocus onClick={onClose}>
            Close
          </Button>
        </div>
      </Dialog>
    );
  }

  if (step.step === "running") {
    const fraction = importFraction(step);
    return (
      // Escape doesn't close it: the import runs on until it's cancelled.
      <Dialog title="Importing…" onClose={() => undefined}>
        <div className="flex items-center gap-2 text-sm">
          <Spinner className="text-muted" />
          <span aria-live="polite">{step.rows === 0 && step.bytes === 0 ? "Starting…" : importProgressText(step)}</span>
        </div>
        <div role="progressbar" aria-label="Import progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)} className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/10">
          <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${fraction * 100}%` }} />
        </div>
        <p className="mt-3 text-xs text-muted">Rows go in as the file is read, a batch at a time. Cancelling stops after the current batch; the rows before it stay.</p>
        <div className="mt-5 flex justify-end">
          <Button variant="danger" onClick={cancel}>
            Cancel import
          </Button>
        </div>
      </Dialog>
    );
  }

  if (step.step === "columns" && preview) {
    const setColumn = (index: number, change: Partial<ColumnPlan>) => setPlan((p) => p.map((c, i) => (i === index ? { ...c, ...change } : c)));
    const included = plan.filter((c) => c.include && c.target !== "").length;
    return (
      <Dialog title={title} onClose={onClose} wide>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void start();
          }}
        >
          {into.kind === "new" && (
            <div>
              <label htmlFor="import-table" className="mb-1.5 block text-sm font-medium">
                {word === "table" ? "Table name" : "Collection name"}
              </label>
              <input id="import-table" className={`${inputClass} font-mono`} value={tableName} spellCheck={false} maxLength={128} autoFocus onChange={(e) => setTableName(e.target.value)} />
            </div>
          )}
          <div className="max-h-80 overflow-auto rounded-md border border-border">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-panel text-left text-xs text-muted">
                <tr>
                  {into.kind === "new" && <th className="w-8 px-2 py-1.5 font-normal">Import</th>}
                  <th className="px-2 py-1.5 font-normal">File column</th>
                  <th className="px-2 py-1.5 font-normal">{into.kind === "new" ? "Name" : `Goes into`}</th>
                  <th className="px-2 py-1.5 font-normal">Values</th>
                  {needsTypes && <th className="px-2 py-1.5 font-normal">Type</th>}
                </tr>
              </thead>
              <tbody>
                {plan.map((column, i) => {
                  const name = preview.columns[column.source]?.name ?? "";
                  const off = into.kind === "new" ? !column.include : column.target === "";
                  return (
                    <tr key={column.source} className="border-t border-border">
                      {into.kind === "new" && (
                        <td className="px-2 py-1 text-center">
                          <input type="checkbox" className="accent-accent" aria-label={`Import ${name}`} checked={column.include} onChange={(e) => setColumn(i, { include: e.target.checked })} />
                        </td>
                      )}
                      <td className={`max-w-48 truncate px-2 py-1 font-mono text-xs ${off ? "text-muted line-through" : ""}`} title={name}>
                        {name}
                      </td>
                      <td className="px-2 py-1">
                        {into.kind === "new" ? (
                          <input className={`${inputClass} font-mono`} aria-label={`Name of ${name}`} value={column.target} disabled={!column.include} spellCheck={false} maxLength={128} onChange={(e) => setColumn(i, { target: e.target.value })} />
                        ) : (
                          <select className={inputClass} aria-label={`Column ${name} goes into`} value={column.target} onChange={(e) => {
                              const field = fields?.find((f) => f.name === e.target.value);
                              const fileKind = preview.columns[column.source]?.kind ?? "text";
                              setColumn(i, { target: e.target.value, include: field !== undefined, kind: field ? kindFor(field, fileKind) : fileKind });
                            }}>
                            <option value="">Don't import</option>
                            {(fields ?? []).map((f) => (
                              <option key={f.name} value={f.name}>
                                {f.name} ({f.type})
                              </option>
                            ))}
                          </select>
                        )}
                      </td>
                      <td className="px-2 py-1">
                        <select
                          className={inputClass}
                          aria-label={`Values of ${name}`}
                          value={column.kind}
                          disabled={off}
                          onChange={(e) => {
                            const kind = e.target.value as ColumnPlan["kind"];
                            setColumn(i, { kind, ...(types ? { type: types[kind] } : {}) });
                          }}
                        >
                          {KINDS.map((k) => (
                            <option key={k.value} value={k.value}>
                              {k.label}
                            </option>
                          ))}
                        </select>
                      </td>
                      {needsTypes && (
                        <td className="px-2 py-1">
                          <input className={`${inputClass} font-mono`} aria-label={`Type of ${name}`} value={column.type} disabled={off} spellCheck={false} maxLength={100} onChange={(e) => setColumn(i, { type: e.target.value })} />
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className={`text-xs ${problem ? "text-danger" : "text-muted"}`}>
            {problem ??
              (into.kind === "new"
                ? `Every column allows empty values. Values that don't match their column stop the import at that row; the rows before it stay in the ${word}.`
                : `Values that don't match their column stop the import at that row; the rows before it stay in the ${word}.`)}
          </p>
          {error && <Alert tone="danger" title={error.message}>{error.detail}</Alert>}
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setStep({ step: "file" })}>
              Back
            </Button>
            <Button type="submit" variant="primary" disabled={problem !== undefined}>
              Import {included} {included === 1 ? "column" : "columns"}
            </Button>
          </div>
        </form>
      </Dialog>
    );
  }

  return (
    <Dialog title={title} onClose={onClose} wide>
      <div className="space-y-4">
        {preview ? (
          <>
            <div className="flex items-center gap-3 text-sm">
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium">{preview.fileName}</span>
                <span className="text-muted">
                  {" "}
                  · {FORMAT_NAMES[preview.format]} · {formatBytes(preview.size)}
                </span>
              </span>
              <Button disabled={busy} onClick={() => void choose()}>
                Choose another…
              </Button>
            </div>
            <FileOptions preview={preview} disabled={busy} onChange={reread} />
            <PreviewTable preview={preview} />
            <p className="text-xs text-muted">{sampleText(preview)} Check the column names and values before going on.</p>
          </>
        ) : (
          <div className="flex flex-col items-center gap-3 py-6 text-center text-sm text-muted">
            <p>Import rows from a CSV, Excel (.xlsx) or JSON file.</p>
            <Button variant="primary" disabled={busy} onClick={() => void choose()}>
              {busy ? "Reading…" : "Choose a file…"}
            </Button>
          </div>
        )}
        {busy && preview && (
          <p className="flex items-center gap-2 text-xs text-muted">
            <Spinner /> Reading the file…
          </p>
        )}
        {error && <Alert tone="danger" title={error.message}>{error.detail}</Alert>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!preview || busy || (into.kind === "existing" && fields === null)} onClick={next}>
            Next
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function FileOptions({ preview, disabled, onChange }: { preview: ImportPreview; disabled: boolean; onChange: (options: ImportFileOptions) => void }) {
  const { options, format } = preview;
  if (format === "json") return null;
  return (
    <div className="flex flex-wrap items-center gap-4 text-sm">
      {format === "xlsx" && preview.sheets && (
        <label className="flex items-center gap-2">
          Sheet
          <select className={`${inputClass} w-auto`} value={options.sheet} disabled={disabled} onChange={(e) => onChange({ ...options, sheet: e.target.value })}>
            {preview.sheets.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
      )}
      {format === "csv" && (
        <label className="flex items-center gap-2">
          Separator
          <select className={`${inputClass} w-auto`} value={options.delimiter} disabled={disabled} onChange={(e) => onChange({ ...options, delimiter: e.target.value })}>
            {SEPARATORS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="flex items-center gap-2">
        <input type="checkbox" className="accent-accent" checked={options.header} disabled={disabled} onChange={(e) => onChange({ ...options, header: e.target.checked })} />
        First row has the column names
      </label>
    </div>
  );
}

function PreviewTable({ preview }: { preview: ImportPreview }) {
  const kindLabel = (kind: string) => KINDS.find((k) => k.value === kind)?.label ?? kind;
  return (
    <div className="max-h-72 overflow-auto rounded-md border border-border">
      <table className="text-xs">
        <thead className="sticky top-0 bg-panel text-left">
          <tr>
            {preview.columns.map((c, i) => (
              <th key={i} className="whitespace-nowrap border-b border-border px-2 py-1.5 font-medium">
                <span className="font-mono">{c.name}</span>
                <span className="block font-normal text-muted">{kindLabel(c.kind)}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="font-mono">
          {preview.rows.map((row, r) => (
            <tr key={r} className="border-t border-border/50">
              {row.map((cell, i) => (
                <td key={i} className={`max-w-64 truncate whitespace-nowrap px-2 py-1 ${cell === null ? "text-muted italic" : ""}`} title={cell ?? undefined}>
                  {cell ?? "empty"}
                </td>
              ))}
            </tr>
          ))}
          {preview.rows.length === 0 && (
            <tr>
              <td colSpan={preview.columns.length} className="px-2 py-3 text-center font-sans text-muted">
                No rows below the header.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
