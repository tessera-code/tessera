import { useCallback, useEffect, useState } from "react";
import type { ObjectInfo, ObjectRef, Page } from "@tessera/core";
import type { IpcError } from "../../../shared/ipc";
import { api } from "../api";
import { Alert } from "../connections/ConnectionForm";
import { toIpcError } from "../connections/useConnections";
import { KindIcon, RefreshIcon } from "../components/icons";
import { Button, Spinner } from "../components/ui";
import type { ObjectTab } from "./Navigator";
import { nameOf } from "./tree-model";
import { plainRef } from "./useObjectTree";

/** Rows shown in the data preview. The full grid replaces it. */
export const PREVIEW_ROWS = 100;

type Load<T> = { state: "loading" } | { state: "ok"; value: T } | { state: "failed"; error: IpcError };

function useLoad<T>(run: () => Promise<T>, deps: unknown[]): [Load<T>, () => void] {
  const [result, setResult] = useState<Load<T>>({ state: "loading" });
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    let current = true;
    setResult({ state: "loading" });
    run().then(
      (value) => current && setResult({ state: "ok", value }),
      (err: unknown) => current && setResult({ state: "failed", error: toIpcError(err) }),
    );
    return () => {
      current = false;
    };
    // `run` is a new function every render; `deps` says when to run it again.
  }, [...deps, generation]);
  return [result, useCallback(() => setGeneration((g) => g + 1), [])];
}

/** An opened table, view or collection: its data and its structure. */
export function ObjectPanel({
  connectionId,
  target,
  tab,
  onTab,
}: {
  connectionId: string;
  target: ObjectRef;
  tab: ObjectTab;
  onTab: (tab: ObjectTab) => void;
}) {
  const key = JSON.stringify(target.path);
  const [info, reloadInfo] = useLoad<ObjectInfo>(() => api.db.describe(connectionId, plainRef(target)), [connectionId, key]);
  const [page, reloadPage] = useLoad<Page>(
    () => api.db.read(connectionId, plainRef(target), { limit: PREVIEW_ROWS }),
    [connectionId, key],
  );

  const count = info.state === "ok" ? info.value.approximateCount : undefined;

  return (
    <section aria-label={nameOf(target)} className="flex min-w-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b border-border px-4 py-2.5">
        <KindIcon kind={target.kind} className="text-muted" />
        <h3 className="truncate font-medium">{nameOf(target)}</h3>
        <span className="truncate text-xs text-muted">
          {target.path.slice(0, -1).join(" › ")}
          {count !== undefined && ` · about ${count.toLocaleString()} rows`}
        </span>
        <span className="flex-1" />
        <div role="tablist" aria-label="View" className="flex rounded-md border border-border p-0.5">
          {(["data", "structure"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              onClick={() => onTab(t)}
              className={`rounded px-2.5 py-0.5 text-xs capitalize ${tab === t ? "bg-white/10 text-text" : "text-muted hover:text-text"}`}
            >
              {t}
            </button>
          ))}
        </div>
        <Button
          variant="ghost"
          className="px-2"
          aria-label="Reload"
          title="Reload"
          onClick={() => {
            reloadInfo();
            reloadPage();
          }}
        >
          <RefreshIcon />
        </Button>
      </header>
      <div role="tabpanel" className="min-h-0 flex-1 overflow-auto">
        {tab === "data" ? <DataPreview page={page} /> : <Structure info={info} />}
      </div>
    </section>
  );
}

function Pending({ load }: { load: Load<unknown> }) {
  if (load.state === "loading") {
    return (
      <div className="p-4">
        <Spinner className="text-muted" />
      </div>
    );
  }
  if (load.state === "failed") {
    return (
      <div className="px-4 pb-4">
        <Alert tone="danger" title={load.error.message}>
          {load.error.detail}
        </Alert>
      </div>
    );
  }
  return null;
}

function DataPreview({ page }: { page: Load<Page> }) {
  if (page.state !== "ok") return <Pending load={page} />;
  const { records, fields, nextCursor } = page.value;
  const columns = fields.length > 0 ? fields.map((f) => f.name) : [...new Set(records.flatMap((r) => Object.keys(r)))];
  if (records.length === 0) return <p className="p-4 text-sm text-muted">No rows.</p>;
  return (
    <>
      <table className="min-w-full border-separate border-spacing-0 text-sm">
        <thead className="sticky top-0 bg-panel">
          <tr>
            {columns.map((c) => (
              <th key={c} scope="col" className="border-b border-r border-border px-3 py-1.5 text-left font-medium whitespace-nowrap">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {records.map((r, i) => (
            <tr key={i} className="hover:bg-white/5">
              {columns.map((c) => (
                <td key={c} className="max-w-80 truncate border-b border-r border-border/60 px-3 py-1 font-mono text-xs">
                  <Value value={r[c]} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="px-4 py-2 text-xs text-muted">
        {nextCursor ? `Showing the first ${records.length} rows.` : `${records.length} ${records.length === 1 ? "row" : "rows"}.`}
      </p>
    </>
  );
}

function Value({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="text-muted italic">NULL</span>;
  if (typeof value === "boolean") return <span className="text-accent">{String(value)}</span>;
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return <span title={text.length > 60 ? text.slice(0, 2000) : undefined}>{text.length > 300 ? `${text.slice(0, 300)}…` : text}</span>;
}

function Structure({ info }: { info: Load<ObjectInfo> }) {
  if (info.state !== "ok") return <Pending load={info} />;
  const { fields, indexes } = info.value;
  return (
    <div className="space-y-6 p-4">
      <section aria-labelledby="columns-heading">
        <h4 id="columns-heading" className="mb-2 text-xs font-medium uppercase tracking-wide text-muted">
          Columns ({fields.length})
        </h4>
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted">
            <tr>
              <th className="py-1 pr-4 font-medium">Name</th>
              <th className="py-1 pr-4 font-medium">Type</th>
              <th className="py-1 pr-4 font-medium">Nullable</th>
              <th className="py-1 font-medium">Key</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {fields.map((f) => (
              <tr key={f.name}>
                <td className="py-1.5 pr-4 font-mono text-xs">{f.name}</td>
                <td className="py-1.5 pr-4 font-mono text-xs text-muted">{f.type}</td>
                <td className="py-1.5 pr-4 text-xs">{f.nullable ? "yes" : "no"}</td>
                <td className="py-1.5 text-xs">{f.isPrimaryKey ? <span className="text-warning">primary</span> : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {indexes && (
        <section aria-labelledby="indexes-heading">
          <h4 id="indexes-heading" className="mb-2 text-xs font-medium uppercase tracking-wide text-muted">
            Indexes ({indexes.length})
          </h4>
          {indexes.length === 0 ? (
            <p className="text-sm text-muted">No indexes.</p>
          ) : (
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted">
                <tr>
                  <th className="py-1 pr-4 font-medium">Name</th>
                  <th className="py-1 pr-4 font-medium">Columns</th>
                  <th className="py-1 font-medium">Kind</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {indexes.map((ix) => (
                  <tr key={ix.name}>
                    <td className="py-1.5 pr-4 font-mono text-xs">{ix.name}</td>
                    <td className="py-1.5 pr-4 font-mono text-xs text-muted">{ix.fields.join(", ")}</td>
                    <td className="py-1.5 text-xs">{ix.primary ? "primary" : ix.unique ? "unique" : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </div>
  );
}
