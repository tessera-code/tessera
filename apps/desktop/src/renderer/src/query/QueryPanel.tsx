import { useEffect, useMemo, useRef, useState } from "react";
import { mongoStatementAt, redisStatementAt, statementAt, type ResultSet, type StatementResult } from "@tessera/core";
import type { ConnectionSummary, EngineInfo, IpcError } from "../../../shared/ipc";
import { api, ApiError } from "../api";
import { Alert } from "../connections/ConnectionForm";
import { toIpcError } from "../connections/useConnections";
import { Button, Dialog, Spinner } from "../components/ui";
import { ResultGrid } from "../grid/DataGrid";
import type { SchemaCatalog } from "./catalog";
import { QueryEditor, type EditorHandle, type RunMode } from "./QueryEditor";
import { addToHistory, editorLanguage, loadHistory, saveHistory, sqlDialect, type HistoryEntry } from "./query-model";

type RunState =
  | { state: "idle" }
  | { state: "running"; requestId: string; started: number }
  /** `text` is what ran, so a result can be exported in full by running it again. */
  | { state: "done"; result: ResultSet; text: string }
  | { state: "failed"; error: IpcError };

/** A query tab: the editor on top, results below, history on the side. */
export function QueryPanel({
  tabId,
  connection,
  engine,
  initialText,
  catalog,
  onNotice,
}: {
  tabId: string;
  connection: ConnectionSummary;
  engine: EngineInfo | undefined;
  initialText: string;
  catalog: SchemaCatalog;
  onNotice: (text: string) => void;
}) {
  const editor = useRef<EditorHandle | null>(null);
  const [run, setRun] = useState<RunState>({ state: "idle" });
  const [activeResult, setActiveResult] = useState(0);
  const [confirm, setConfirm] = useState<{ text: string; error: IpcError; range?: { start: number; end: number } | undefined } | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>(() => loadHistory(connection.id));
  const [showHistory, setShowHistory] = useState(false);
  const [editorHeight, setEditorHeight] = useState(240);
  const language = editorLanguage(engine?.engine, engine?.capabilities);
  const isSql = ["sql", "cql", "partiql"].includes(engine?.capabilities.queryLanguage ?? "sql");

  // Elapsed time while a query runs.
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (run.state !== "running") return;
    const timer = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(timer);
  }, [run.state]);

  const remember = (entry: HistoryEntry) =>
    setHistory((h) => {
      const next = addToHistory(h, entry);
      saveHistory(connection.id, next);
      return next;
    });

  /** The text to run for `mode`, and where it sits in the editor (for highlighting). */
  const pick = (mode: RunMode): { text: string; range?: { start: number; end: number } } | null => {
    const e = editor.current;
    if (!e) return null;
    const all = e.getValue();
    if (mode === "all") return all.trim() ? { text: all } : null;
    const selected = e.getSelection();
    if (selected.trim()) return { text: selected };
    const language = engine?.capabilities.queryLanguage ?? "sql";
    if (language !== "sql" && language !== "cql" && language !== "partiql" && language !== "mongo" && language !== "redis") return all.trim() ? { text: all } : null;
    const offset = e.getCursorOffset();
    const statement =
      language === "mongo" ? mongoStatementAt(all, offset) : language === "redis" ? redisStatementAt(all, offset) : statementAt(all, offset, sqlDialect(engine?.engine));
    return statement ? { text: statement.text, range: { start: statement.start, end: statement.end } } : null;
  };

  const execute = async (text: string, range: { start: number; end: number } | undefined, confirmed: boolean) => {
    const requestId = crypto.randomUUID();
    const started = Date.now();
    setRun({ state: "running", requestId, started });
    setNow(started);
    editor.current?.markRunning(range);
    try {
      const result = await api.db.runQuery(connection.id, text, requestId, confirmed ? { confirmed: true } : undefined);
      setRun({ state: "done", result, text });
      setActiveResult(Math.max(0, result.results.findLastIndex((r) => r.fields.length > 0)));
      remember({ text, at: started, ok: true, durationMs: result.durationMs, summary: summarize(result) });
    } catch (err) {
      if (err instanceof ApiError && err.code === "confirmation-required") {
        setRun({ state: "idle" });
        setConfirm({ text, error: toIpcError(err), range });
        return;
      }
      const error = toIpcError(err);
      setRun({ state: "failed", error });
      if (error.code !== "cancelled") remember({ text, at: started, ok: false, summary: error.message });
    } finally {
      editor.current?.markRunning();
    }
  };

  const start = (mode: RunMode) => {
    if (run.state === "running") return;
    const chosen = pick(mode);
    if (!chosen) {
      onNotice("Nothing to run");
      return;
    }
    void execute(chosen.text, chosen.range, false);
  };

  const cancel = () => {
    if (run.state === "running") void api.db.cancel(run.requestId).catch(() => undefined);
  };

  // Drag the bar between editor and results to resize.
  const dragging = useRef<{ startY: number; startHeight: number } | null>(null);
  useEffect(() => {
    const move = (e: MouseEvent) => {
      if (!dragging.current) return;
      setEditorHeight(Math.max(80, Math.min(window.innerHeight - 220, dragging.current.startHeight + e.clientY - dragging.current.startY)));
    };
    const up = () => (dragging.current = null);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, []);

  const results = run.state === "done" ? run.result.results : [];
  const current = results[activeResult];
  // Every row of a capped result can be exported by running the query again, when that's one statement on an engine that streams.
  const whyNotAll = !engine?.capabilities.streaming
    ? "This database can't export more rows of a query than the editor shows."
    : results.length !== 1
      ? "Only these rows can be exported: run the statement on its own to export all of its rows."
      : undefined;
  const streamsAll = whyNotAll === undefined;

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-1.5 border-b border-border px-3 py-1.5 text-xs">
          {run.state === "running" ? (
            <Button variant="danger" className="px-2.5 py-0.5 text-xs" onClick={cancel} title="Stop the running query">
              <Spinner className="size-3" />
              Cancel · {((now - run.started) / 1000).toFixed(1)} s
            </Button>
          ) : (
            <>
              <Button variant="primary" className="px-2.5 py-0.5 text-xs" onClick={() => start("current")} title="Run the selection or the statement at the cursor (Ctrl+Enter)">
                ▶ Run
              </Button>
              <Button variant="ghost" className="px-2 py-0.5 text-xs" onClick={() => start("all")} title="Run everything (Ctrl+Shift+Enter or F5)">
                Run all
              </Button>
            </>
          )}
          {connection.readOnly && <span className="ml-2 rounded border border-border px-1.5 text-muted">Read-only: statements that change data are refused</span>}
          <span className="flex-1" />
          <span className="text-muted">Ctrl+Enter runs the statement at the cursor</span>
          <Button variant="ghost" className="px-2 py-0.5 text-xs" aria-pressed={showHistory} onClick={() => setShowHistory((s) => !s)}>
            History{history.length ? ` (${history.length})` : ""}
          </Button>
        </div>

        <div style={{ height: editorHeight }} className="shrink-0">
          <QueryEditor
            modelId={`${connection.id}/${tabId}`}
            initialText={initialText}
            language={language}
            catalog={isSql ? catalog : undefined}
            onReady={(handle) => (editor.current = handle)}
            onRun={start}
          />
        </div>
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize editor"
          className="h-1.5 shrink-0 cursor-row-resize border-y border-border bg-panel hover:bg-accent/40"
          onMouseDown={(e) => {
            dragging.current = { startY: e.clientY, startHeight: editorHeight };
            e.preventDefault();
          }}
        />

        <section aria-label="Results" className="flex min-h-0 flex-1 flex-col">
          {run.state === "idle" && <p className="p-4 text-sm text-muted">Results appear here.</p>}
          {run.state === "running" && (
            <p className="flex items-center gap-2 p-4 text-sm text-muted">
              <Spinner /> Running…
            </p>
          )}
          {run.state === "failed" && (
            <div className="px-4 pb-4">
              <Alert tone={run.error.code === "cancelled" ? "warning" : "danger"} title={run.error.code === "cancelled" ? "The query was cancelled." : run.error.message}>
                {run.error.code === "cancelled" ? undefined : run.error.detail}
              </Alert>
            </div>
          )}
          {run.state === "done" && (
            <>
              <div role="tablist" aria-label="Statement results" className="flex shrink-0 items-center overflow-x-auto border-b border-border text-xs">
                {results.map((r, i) => (
                  <button
                    key={i}
                    type="button"
                    role="tab"
                    aria-selected={i === activeResult}
                    onClick={() => setActiveResult(i)}
                    className={`shrink-0 border-r border-border px-3 py-1.5 ${i === activeResult ? "bg-bg text-text" : "text-muted hover:text-text"}`}
                  >
                    {resultLabel(r, i, results.length)}
                  </button>
                ))}
                <span className="flex-1" />
                <span className="px-3 text-muted">
                  {results.length} {results.length === 1 ? "statement" : "statements"} in {formatMs(run.result.durationMs)}
                </span>
              </div>
              {current && current.fields.length > 0 ? (
                <ResultGrid
                  key={`${run.result.durationMs}-${activeResult}`}
                  connectionId={connection.id}
                  result={current}
                  exportAll={streamsAll ? { kind: "query", connectionId: connection.id, text: run.text } : undefined}
                  whyNotAll={whyNotAll}
                  onNotice={onNotice}
                />
              ) : (
                <p className="p-4 text-sm text-muted">{current ? statusOf(current) : "The query returned nothing."}</p>
              )}
            </>
          )}
        </section>
      </div>

      {showHistory && (
        <HistoryPanel
          history={history}
          onPick={(entry) => {
            editor.current?.setValue(entry.text);
            editor.current?.focus();
          }}
          onClear={() => {
            setHistory([]);
            saveHistory(connection.id, []);
          }}
        />
      )}

      {confirm && (
        <Dialog title="Run destructive statements?" onClose={() => setConfirm(null)} wide>
          <p className="text-sm text-muted">{confirm.error.message.replace(" Confirm to run it.", "").replace(" Confirm to run them.", "")}</p>
          <pre className="mt-3 max-h-[40vh] overflow-auto whitespace-pre-wrap rounded-md border border-danger/40 bg-danger/10 p-3 font-mono text-xs">
            {confirm.error.detail}
          </pre>
          <p className="mt-3 text-sm">
            This runs on <strong>{connection.name}</strong>. It can't be undone unless you're inside a transaction.
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button autoFocus onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const { text, range } = confirm;
                setConfirm(null);
                void execute(text, range, true);
              }}
            >
              Run anyway
            </Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function summarize(result: ResultSet): string {
  const withRows = result.results.filter((r) => r.fields.length > 0);
  const last = withRows[withRows.length - 1] ?? result.results[result.results.length - 1];
  return last ? statusOf(last) : "Done";
}

function statusOf(r: StatementResult): string {
  if (r.fields.length > 0) return `${r.records.length.toLocaleString()}${r.truncated ? "+" : ""} ${r.records.length === 1 ? "row" : "rows"}`;
  if (r.affected !== undefined) return `${r.affected.toLocaleString()} ${r.affected === 1 ? "row" : "rows"} affected`;
  return "Done";
}

function resultLabel(r: StatementResult, i: number, total: number): string {
  const prefix = total > 1 ? `${i + 1}: ` : "";
  return `${prefix}${statusOf(r)}${r.note ? ` · ${r.note}` : ""}`;
}

function HistoryPanel({ history, onPick, onClear }: { history: HistoryEntry[]; onPick: (entry: HistoryEntry) => void; onClear: () => void }) {
  const format = useMemo(() => new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }), []);
  return (
    <aside aria-label="Query history" className="flex w-72 shrink-0 flex-col border-l border-border bg-panel">
      <div className="flex items-center justify-between border-b border-border px-3 py-1.5 text-xs">
        <span className="font-medium">History</span>
        {history.length > 0 && (
          <button type="button" className="text-muted hover:text-text" onClick={onClear}>
            Clear
          </button>
        )}
      </div>
      {history.length === 0 ? (
        <p className="p-3 text-xs text-muted">Queries you run on this connection appear here. They're kept on this computer only.</p>
      ) : (
        <ul className="flex-1 overflow-y-auto text-xs">
          {history.map((entry, i) => (
            <li key={`${entry.at}-${i}`}>
              <button
                type="button"
                onClick={() => onPick(entry)}
                title="Put this query in the editor"
                className="block w-full border-b border-border/60 px-3 py-2 text-left hover:bg-white/5"
              >
                <span className="line-clamp-3 whitespace-pre-wrap break-all font-mono">{entry.text}</span>
                <span className={`mt-1 block ${entry.ok ? "text-muted" : "text-danger"}`}>
                  {format.format(entry.at)} · {entry.summary}
                  {entry.durationMs !== undefined && ` · ${formatMs(entry.durationMs)}`}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

/** "<1 ms", "42 ms", "1,234 ms". */
function formatMs(ms: number): string {
  return ms < 1 ? "<1 ms" : `${Math.round(ms).toLocaleString()} ms`;
}
