import { useCallback, useEffect, useState } from "react";
import type { ObjectInfo, ObjectRef } from "@tessera/core";
import type { IpcError } from "../../../shared/ipc";
import { api } from "../api";
import { Alert } from "../connections/ConnectionForm";
import { toIpcError } from "../connections/useConnections";
import { KindIcon, RefreshIcon } from "../components/icons";
import { Button, Spinner } from "../components/ui";
import { relativeName } from "../diagram/er-model";
import { DataGrid } from "../grid/DataGrid";
import type { ObjectTab } from "./Navigator";
import { nameOf } from "./tree-model";
import { plainRef } from "./useObjectTree";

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

/** An opened table, view or collection: its rows (in the grid) and its structure. */
export function ObjectPanel({
  connectionId,
  target,
  tab,
  onTab,
  onNotice,
  readOnly,
  transactional,
  documents,
  keys = false,
  onDirtyChange,
}: {
  connectionId: string;
  target: ObjectRef;
  tab: ObjectTab;
  onTab: (tab: ObjectTab) => void;
  onNotice: (text: string) => void;
  readOnly: boolean;
  transactional: boolean;
  /** Whether documents can be opened and edited as JSON (document databases). */
  documents: boolean;
  /** Whether keys can be opened in the key editor (key-value stores). */
  keys?: boolean;
  onDirtyChange?: (changes: number) => void;
}) {
  const key = JSON.stringify(target.path);
  const [info, reloadInfo] = useLoad<ObjectInfo>(() => api.db.describe(connectionId, plainRef(target)), [connectionId, key]);

  const count = info.state === "ok" ? info.value.approximateCount : undefined;

  return (
    <section aria-label={nameOf(target)} className="flex min-h-0 min-w-0 flex-1 flex-col">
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
        {tab === "structure" && (
          <Button variant="ghost" className="px-2" aria-label="Reload structure" title="Reload structure" onClick={reloadInfo}>
            <RefreshIcon />
          </Button>
        )}
      </header>
      {/* Both stay mounted, so switching views keeps the loaded rows and scroll position. */}
      <div role="tabpanel" hidden={tab !== "data"} className="flex min-h-0 flex-1 flex-col">
        <DataGrid
          connectionId={connectionId}
          target={target}
          info={info.state === "ok" ? info.value : undefined}
          readOnly={readOnly}
          transactional={transactional}
          documents={documents}
          keys={keys}
          onNotice={onNotice}
          onDirtyChange={onDirtyChange}
        />
      </div>
      <div role="tabpanel" hidden={tab !== "structure"} className="min-h-0 flex-1 overflow-auto">
        <Structure info={info} />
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

function Structure({ info }: { info: Load<ObjectInfo> }) {
  if (info.state !== "ok") return <Pending load={info} />;
  const { ref, fields, indexes, foreignKeys } = info.value;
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
      {foreignKeys && (
        <section aria-labelledby="foreign-keys-heading">
          <h4 id="foreign-keys-heading" className="mb-2 text-xs font-medium uppercase tracking-wide text-muted">
            Foreign keys ({foreignKeys.length})
          </h4>
          {foreignKeys.length === 0 ? (
            <p className="text-sm text-muted">No foreign keys.</p>
          ) : (
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted">
                <tr>
                  <th className="py-1 pr-4 font-medium">Name</th>
                  <th className="py-1 pr-4 font-medium">Columns</th>
                  <th className="py-1 font-medium">References</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {foreignKeys.map((fk) => (
                  <tr key={fk.name}>
                    <td className="py-1.5 pr-4 font-mono text-xs">{fk.name}</td>
                    <td className="py-1.5 pr-4 font-mono text-xs text-muted">{fk.fields.join(", ")}</td>
                    <td className="py-1.5 font-mono text-xs">
                      {relativeName(ref, fk.references)} ({fk.referencedFields.join(", ")})
                    </td>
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
