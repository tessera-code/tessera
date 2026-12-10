import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import type { ObjectRef } from "@tessera/core";
import type { ConnectionSummary, EngineInfo } from "../../../shared/ipc";
import { Button, Dialog, Spinner } from "../components/ui";
import { Alert } from "./ConnectionForm";
import { EngineBadge } from "./EngineBadge";
import { connectionSubtitle, defaultDatabase } from "./form-model";
import { Navigator } from "../navigator/Navigator";
import { ObjectPanel } from "../navigator/ObjectPanel";
import { canDiagram } from "../diagram/er-model";
import { canImportInto, canImportNew, tableWord, type ImportInto } from "../import/import-model";
import { closeTab, cycle, noTabs, openCompareTab, openDiagramTab, openQueryTab, openTab, setView, tabLabel, tabTitle, type Tab, type Tabs } from "../navigator/tabs";
import { SchemaCatalog } from "../query/catalog";
import { selectStatement } from "../query/query-model";
import { KindIcon } from "../components/icons";
import type { ConnectionStatus } from "./useConnections";

/**
 * The selected connection: its status, connect / disconnect, and once
 * connected, its objects.
 */
export function ConnectionView({
  connection: c,
  engine,
  status,
  onConnect,
  onDisconnect,
  onEdit,
  onDirtyChange,
  peers = [c],
}: {
  connection: ConnectionSummary;
  engine: EngineInfo | undefined;
  status: ConnectionStatus;
  onConnect: () => void;
  onDisconnect: () => void;
  onEdit: () => void;
  /** Staged edits across this connection's tabs. */
  onDirtyChange?: (changes: number) => void;
  /** Open connections of the same engine, this one included, for schema compare. */
  peers?: ConnectionSummary[];
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header
        className="flex items-center gap-3 border-b border-border px-6 py-4"
        style={c.color ? { boxShadow: `inset 0 3px 0 ${c.color}` } : undefined}
      >
        <EngineBadge engine={c.engine} title={engine?.displayName ?? c.engine} />
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-2 truncate text-lg font-semibold">
            {c.name}
            {c.readOnly && <span className="rounded border border-border px-1.5 text-xs font-normal text-muted">Read-only</span>}
          </h2>
          <p className="truncate text-sm text-muted">{connectionSubtitle(c, engine)}</p>
        </div>
        <Button onClick={onEdit}>Edit</Button>
        {status.state === "connected" ? (
          <Button onClick={onDisconnect}>Disconnect</Button>
        ) : (
          <Button variant="primary" onClick={onConnect} disabled={status.state === "connecting"}>
            {status.state === "connecting" && <Spinner />}
            {status.state === "connecting" ? "Connecting" : "Connect"}
          </Button>
        )}
      </header>

      {status.state === "connected" ? (
        <Workspace connection={c} engine={engine} onDirtyChange={onDirtyChange} peers={peers} />
      ) : (
        <div className="flex-1 overflow-y-auto px-6 py-5">
          {status.state === "failed" && (
            <Alert tone="danger" title={status.error.message}>
              {status.error.detail}
            </Alert>
          )}
          {status.state === "closed" && <p className="text-sm text-muted">Not connected. Double-click a connection, or press Connect.</p>}
          {status.state === "connecting" && <p className="text-sm text-muted">Connecting…</p>}
        </div>
      )}
    </div>
  );
}

// The query editor (Monaco) is large, so it loads the first time a query tab opens.
const QueryPanel = lazy(() => import("../query/QueryPanel").then((m) => ({ default: m.QueryPanel })));
// Schema compare uses Monaco too.
const SchemaComparePanel = lazy(() => import("../compare/SchemaComparePanel").then((m) => ({ default: m.SchemaComparePanel })));
// ER diagrams bring a layout library.
const ImportDialog = lazy(() => import("../import/ImportDialog").then((m) => ({ default: m.ImportDialog })));
const ErDiagramPanel = lazy(() => import("../diagram/ErDiagramPanel").then((m) => ({ default: m.ErDiagramPanel })));

/** An open connection: the object tree beside tabs of opened objects. */
function Workspace({
  connection,
  engine,
  onDirtyChange,
  peers,
}: {
  connection: ConnectionSummary;
  engine: EngineInfo | undefined;
  onDirtyChange?: ((changes: number) => void) | undefined;
  peers: ConnectionSummary[];
}) {
  const [state, setState] = useState<Tabs>(noTabs);
  // Staged edits per tab, so closing one with unapplied edits asks first.
  const [dirty, setDirty] = useState<Record<string, number>>({});
  const totalDirty = Object.values(dirty).reduce((a, b) => a + b, 0);
  useEffect(() => onDirtyChange?.(totalDirty), [totalDirty, onDirtyChange]);
  // Disconnecting unmounts the workspace, and its edits with it.
  useEffect(() => () => onDirtyChange?.(0), [onDirtyChange]);
  const [confirmClose, setConfirmClose] = useState<string | null>(null);
  const requestClose = (id: string) => {
    if ((dirty[id] ?? 0) > 0) setConfirmClose(id);
    else close(id);
  };
  const close = (id: string) => {
    setState((s) => closeTab(s, id));
    setDirty(({ [id]: _, ...rest }) => rest);
  };
  const [notice, setNotice] = useState<string | null>(null);
  const database = defaultDatabase(connection, engine);
  const active = state.tabs.find((t) => t.id === state.active);
  // Table and column names for autocomplete, loaded once per connection when first needed.
  const catalog = useMemo(
    () => new SchemaCatalog(connection.id, engine?.engine, engine?.capabilities, database),
    [connection.id, engine, database],
  );
  const newQuery = (text = "") => setState((s) => openQueryTab(s, text));
  const capabilities = engine?.capabilities;
  const [importing, setImporting] = useState<{ into: ImportInto; place: string } | null>(null);
  const [treeRefresh, setTreeRefresh] = useState<{ ref: ObjectRef; seq: number } | undefined>();
  const importLabel = (ref: ObjectRef): string | undefined => {
    if (connection.readOnly) return undefined;
    if (canImportInto(ref, capabilities)) return "Import data…";
    if (canImportNew(ref, capabilities)) return `Import into a new ${tableWord(capabilities)}…`;
    return undefined;
  };
  const startImport = (ref: ObjectRef) => {
    const into: ImportInto = canImportInto(ref, capabilities) ? { kind: "existing", target: ref } : { kind: "new", parent: ref };
    setImporting({ into, place: ref.path.at(-1) ?? connection.name });
  };

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 2000);
    return () => clearTimeout(timer);
  }, [notice]);

  const copy = (text: string, what: string) => {
    navigator.clipboard.writeText(text).then(
      () => setNotice(`${what} copied`),
      () => setNotice("Couldn't copy to the clipboard"),
    );
  };

  return (
    <div
      className="flex min-h-0 flex-1"
      onKeyDown={(e) => {
        const ctrl = e.ctrlKey || e.metaKey;
        if (ctrl && e.key.toLowerCase() === "w" && state.active) requestClose(state.active);
        else if (ctrl && e.key === "Tab") setState((s) => cycle(s, e.shiftKey ? -1 : 1));
        else if (ctrl && e.key.toLowerCase() === "t") newQuery();
        else return;
        e.preventDefault();
      }}
    >
      <Navigator
        connectionId={connection.id}
        preferredDatabase={database}
        selected={active?.kind === "object" ? active.target : null}
        onOpen={(target, view) => setState((s) => openTab(s, target, view))}
        onOpenQuery={
          ["sql", "cql", "partiql", "mongo", "redis"].includes(engine?.capabilities.queryLanguage ?? "sql") ? (target) => newQuery(selectStatement(target, engine?.engine, engine?.capabilities)) : undefined
        }
        onCopy={copy}
        onCompare={engine?.capabilities.schemaCompare ? (target) => setState((s) => openCompareTab(s, target)) : undefined}
        onDiagram={engine?.capabilities.model === "relational" ? (target) => setState((s) => openDiagramTab(s, target)) : undefined}
        canDiagram={(ref) => canDiagram(ref, engine?.capabilities)}
        importLabel={importLabel}
        onImport={startImport}
        refreshRequest={treeRefresh}
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {state.tabs.length > 0 && (
          <TabBar
            tabs={state.tabs}
            active={state.active}
            onActivate={(id) => setState((s) => ({ ...s, active: id }))}
            onClose={requestClose}
            onNewQuery={() => newQuery()}
            dirty={dirty}
            connectionName={connection.name}
          />
        )}
        {/* Every open tab stays mounted, so switching back keeps its rows, sort and scroll position. */}
        {state.tabs.map((tab) => (
          <div key={tab.id} hidden={tab.id !== state.active} className="flex min-h-0 flex-1 flex-col">
            {tab.kind === "object" ? (
              <ObjectPanel
                connectionId={connection.id}
                target={tab.target}
                tab={tab.view}
                onTab={(view) => setState((s) => setView(s, tab.id, view))}
                onNotice={setNotice}
                readOnly={connection.readOnly}
                transactional={engine?.capabilities.transactions ?? false}
                documents={engine?.capabilities.documentEditing ?? false}
                keys={engine?.capabilities.keyEditing ?? false}
                onDirtyChange={(n) => setDirty((d) => (d[tab.id] === n ? d : { ...d, [tab.id]: n }))}
              />
            ) : tab.kind === "query" ? (
              <Suspense fallback={<Spinner className="m-4 text-muted" />}>
                <QueryPanel tabId={tab.id} connection={connection} engine={engine} initialText={tab.initialText} catalog={catalog} onNotice={setNotice} />
              </Suspense>
            ) : tab.kind === "diagram" ? (
              <Suspense fallback={<Spinner className="m-4 text-muted" />}>
                <ErDiagramPanel connection={connection} target={tab.target} onOpen={(target) => setState((s) => openTab(s, target, "data"))} onNotice={setNotice} />
              </Suspense>
            ) : (
              <Suspense fallback={<Spinner className="m-4 text-muted" />}>
                <SchemaComparePanel connection={connection} engine={engine} target={tab.target} peers={peers} onOpenQuery={newQuery} onNotice={setNotice} />
              </Suspense>
            )}
          </div>
        ))}
        {state.tabs.length === 0 && (
          <div className="m-auto flex flex-col items-center gap-3 p-8 text-center text-sm text-muted">
            <p>Pick a table on the left to see its data and structure, or write a query.</p>
            <Button onClick={() => newQuery()}>New query (Ctrl+T)</Button>
          </div>
        )}
      </div>
      {importing && (
        <Suspense fallback={null}>
          <ImportDialog
            connectionId={connection.id}
            capabilities={capabilities}
            into={importing.into}
            placeName={importing.place}
            onClose={() => setImporting(null)}
            onOpen={(target) => setState((s) => openTab(s, target, "data"))}
            onTableMade={(parent) => setTreeRefresh((r) => ({ ref: parent, seq: (r?.seq ?? 0) + 1 }))}
          />
        </Suspense>
      )}
      {confirmClose && (
        <Dialog title="Discard staged changes?" onClose={() => setConfirmClose(null)}>
          <p className="text-sm text-muted">
            {dirty[confirmClose] === 1 ? "1 change in this tab hasn't" : `${dirty[confirmClose]} changes in this tab haven't`} been applied. Closing the tab discards them.
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button autoFocus onClick={() => setConfirmClose(null)}>
              Keep editing
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                close(confirmClose);
                setConfirmClose(null);
              }}
            >
              Discard and close
            </Button>
          </div>
        </Dialog>
      )}
      <p role="status" aria-live="polite" className="pointer-events-none fixed bottom-10 left-1/2 z-50 -translate-x-1/2">
        {notice && <span className="rounded-md border border-border bg-panel px-3 py-1.5 text-sm shadow-lg">{notice}</span>}
      </p>
    </div>
  );
}

function TabBar({
  tabs,
  active,
  dirty,
  onActivate,
  onClose,
  onNewQuery,
  connectionName,
}: {
  tabs: Tab[];
  connectionName: string;
  active: string | null;
  dirty: Record<string, number>;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onNewQuery: () => void;
}) {
  return (
    <div role="tablist" aria-label="Open tabs" className="flex shrink-0 overflow-x-auto border-b border-border bg-panel">
      {tabs.map((tab) => {
        const selected = tab.id === active;
        const name = tabLabel(tab, connectionName);
        return (
          <div
            key={tab.id}
            className={`group flex shrink-0 items-center border-r border-border ${selected ? "bg-bg" : "hover:bg-white/5"}`}
            onAuxClick={(e) => {
              if (e.button === 1) onClose(tab.id);
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={selected}
              title={tabTitle(tab, connectionName)}
              onClick={() => onActivate(tab.id)}
              className={`flex items-center gap-1.5 py-1.5 pl-3 pr-1 text-xs ${selected ? "text-text" : "text-muted"}`}
            >
              {tab.kind === "object" ? (
                <KindIcon kind={tab.target.kind} />
              ) : tab.kind === "compare" ? (
                <span aria-hidden className="text-[11px] text-accent">
                  ⇄
                </span>
              ) : tab.kind === "diagram" ? (
                <span aria-hidden className="text-[10px] font-semibold text-accent">
                  ER
                </span>
              ) : (
                <span aria-hidden className="font-mono text-[10px] text-accent">
                  SQL
                </span>
              )}
              <span className="max-w-48 truncate">{name}</span>
              {(dirty[tab.id] ?? 0) > 0 && (
                <span className="size-1.5 rounded-full bg-warning" role="img" aria-label="Has staged changes" title="Staged changes not applied yet" />
              )}
            </button>
            <button
              type="button"
              aria-label={`Close ${name}`}
              title="Close (Ctrl+W)"
              onClick={() => onClose(tab.id)}
              className={`mr-1 rounded px-1 text-muted hover:bg-white/10 hover:text-text ${selected ? "" : "opacity-0 group-hover:opacity-100"}`}
            >
              ×
            </button>
          </div>
        );
      })}
      <button
        type="button"
        aria-label="New query"
        title="New query (Ctrl+T)"
        onClick={onNewQuery}
        className="shrink-0 px-3 text-muted hover:bg-white/5 hover:text-text"
      >
        +
      </button>
    </div>
  );
}
