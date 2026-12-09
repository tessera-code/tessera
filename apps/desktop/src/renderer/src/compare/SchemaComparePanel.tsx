import { useEffect, useMemo, useRef, useState } from "react";
import type { ObjectRef } from "@tessera/core";
import type { ConnectionSummary, EngineInfo, IpcError, SchemaComparison } from "../../../shared/ipc";
import { api } from "../api";
import { Alert } from "../connections/ConnectionForm";
import { toIpcError } from "../connections/useConnections";
import { Button, Spinner } from "../components/ui";
import { KindIcon } from "../components/icons";
import { monaco } from "../query/monaco";
import { editorLanguage } from "../query/query-model";
import { defaultSourceSchema, objectKey, STATUS_HELP, STATUS_LABEL, summarize, visibleObjects } from "./compare-model";

type Compared = { result: SchemaComparison; sourceName: string };
type RunState = { state: "idle" } | { state: "running" } | { state: "done"; compared: Compared } | { state: "failed"; error: IpcError };

const selectClass = "min-w-0 rounded-md border border-border bg-bg px-2 py-1 text-sm outline-none focus:border-accent disabled:opacity-50";

const STATUS_CLASS = {
  added: "border-success/40 text-success",
  removed: "border-danger/40 text-danger",
  changed: "border-warning/40 text-warning",
  same: "border-border text-muted",
} as const;

/**
 * Schema compare: this connection's schema (the target) against a schema on
 * any open connection of the same engine (the source). Lists what differs,
 * shows each object's DDL side by side, and makes the script that turns the
 * target into the source, to copy or open in the query editor.
 */
export function SchemaComparePanel({
  connection,
  engine,
  target,
  peers,
  onOpenQuery,
  onNotice,
}: {
  connection: ConnectionSummary;
  engine: EngineInfo | undefined;
  target: ObjectRef;
  /** Open connections of the same engine, this one included: where the source can be. */
  peers: ConnectionSummary[];
  onOpenQuery: (text: string) => void;
  onNotice: (text: string) => void;
}) {
  const [targetDatabase = "", targetSchema = ""] = target.path;
  const [sourceId, setSourceId] = useState(connection.id);
  const sourceConnection = peers.find((p) => p.id === sourceId) ?? connection;
  const [databases, setDatabases] = useState<string[] | null>(null);
  const [database, setDatabase] = useState(targetDatabase);
  const [schemas, setSchemas] = useState<string[] | null>(null);
  const [schema, setSchema] = useState("");
  const [pickError, setPickError] = useState<string | null>(null);
  const [run, setRun] = useState<RunState>({ state: "idle" });
  const [showSame, setShowSame] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [pane, setPane] = useState<"object" | "script">("object");
  const language = editorLanguage(engine?.engine, engine?.capabilities);

  // A source connection that was closed falls back to this one.
  useEffect(() => {
    if (!peers.some((p) => p.id === sourceId)) setSourceId(connection.id);
  }, [peers, sourceId, connection.id]);

  // The source connection's databases.
  useEffect(() => {
    let current = true;
    setDatabases(null);
    setPickError(null);
    api.db.listNamespaces(sourceConnection.id).then(
      (list) => {
        if (!current) return;
        const names = list.filter((n) => n.kind === "database").map((n) => n.path[0]!);
        setDatabases(names);
        setDatabase((d) => (names.includes(d) ? d : names.includes(targetDatabase) ? targetDatabase : (names[0] ?? "")));
      },
      (err: unknown) => current && setPickError(toIpcError(err).message),
    );
    return () => {
      current = false;
    };
  }, [sourceConnection.id, targetDatabase]);

  // The chosen database's schemas.
  useEffect(() => {
    if (!database) return;
    let current = true;
    setSchemas(null);
    api.db.listNamespaces(sourceConnection.id, { path: [database], kind: "database" }).then(
      (list) => {
        if (!current) return;
        const names = list.filter((n) => n.kind === "schema").map((n) => n.path[1]!);
        setSchemas(names);
        const sameDatabase = sourceConnection.id === connection.id && database === targetDatabase;
        setSchema((s) => (names.includes(s) && !(sameDatabase && s === targetSchema) ? s : (defaultSourceSchema(names, { schema: targetSchema, sameDatabase }) ?? "")));
      },
      (err: unknown) => current && setPickError(toIpcError(err).message),
    );
    return () => {
      current = false;
    };
  }, [sourceConnection.id, database, connection.id, targetDatabase, targetSchema]);

  const compare = async () => {
    if (!schema) return;
    setRun({ state: "running" });
    try {
      const result = await api.db.compareSchemas(
        { connectionId: sourceConnection.id, schema: { path: [database, schema], kind: "schema" } },
        { connectionId: connection.id, schema: target },
      );
      setRun({ state: "done", compared: { result, sourceName: `${database}.${schema}${sourceConnection.id === connection.id ? "" : ` on ${sourceConnection.name}`}` } });
      const first = result.objects.find((o) => o.status !== "same");
      setSelected(first ? objectKey(first) : null);
      setPane(first ? "object" : "script");
    } catch (err) {
      setRun({ state: "failed", error: toIpcError(err) });
    }
  };

  const compared = run.state === "done" ? run.compared : null;
  const objects = useMemo(() => (compared ? visibleObjects(compared.result.objects, showSame) : []), [compared, showSame]);
  const current = compared?.result.objects.find((o) => objectKey(o) === selected);
  const sameAsTarget = sourceConnection.id === connection.id && database === targetDatabase && schema === targetSchema;
  const targetName = `${targetDatabase}.${targetSchema}`;

  const copyScript = (script: string) =>
    navigator.clipboard.writeText(script).then(
      () => onNotice("Script copied"),
      () => onNotice("Couldn't copy to the clipboard"),
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-sm">
        <span>
          Make <strong className="font-semibold">{targetName}</strong> match
        </span>
        {peers.length > 1 && (
          <select aria-label="Source connection" className={selectClass} value={sourceConnection.id} onChange={(e) => setSourceId(e.target.value)}>
            {peers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
        <select aria-label="Source database" className={selectClass} value={database} disabled={!databases} onChange={(e) => setDatabase(e.target.value)}>
          {(databases ?? [database]).map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
        <select aria-label="Source schema" className={selectClass} value={schema} disabled={!schemas} onChange={(e) => setSchema(e.target.value)}>
          {(schemas ?? [schema]).map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <Button variant="primary" onClick={() => void compare()} disabled={!schema || sameAsTarget || run.state === "running"}>
          {run.state === "running" && <Spinner />}
          {compared ? "Compare again" : "Compare"}
        </Button>
        {sameAsTarget && <span className="text-xs text-muted">Pick a different schema to compare with.</span>}
        {peers.length === 1 && <span className="text-xs text-muted">Connect to another {engine?.displayName ?? ""} server to compare with its schemas too.</span>}
      </div>

      {pickError && (
        <div className="px-4">
          <Alert tone="danger" title={pickError} />
        </div>
      )}
      {run.state === "failed" && (
        <div className="px-4">
          <Alert tone="danger" title={run.error.message}>
            {run.error.detail}
          </Alert>
        </div>
      )}
      {run.state === "idle" && (
        <p className="m-auto max-w-md p-8 text-center text-sm text-muted">
          Pick the schema that {targetName} should look like, then press Compare. Tessera lists what differs and writes a script that changes {targetName} to
          match. Nothing changes until you run the script yourself.
        </p>
      )}
      {run.state === "running" && !compared && <Spinner className="m-auto text-muted" />}

      {compared && (
        <div className="flex min-h-0 flex-1">
          <div className="flex w-72 shrink-0 flex-col border-r border-border">
            <p className="border-b border-border px-3 py-2 text-xs text-muted" role="status">
              {summarize(compared.result.objects)}
            </p>
            <ul aria-label="Compared objects" className="flex-1 overflow-y-auto py-1 text-sm">
              {objects.map((o) => {
                const key = objectKey(o);
                const active = pane === "object" && key === selected;
                return (
                  <li key={key}>
                    <button
                      type="button"
                      aria-current={active}
                      title={o.summary || STATUS_HELP[o.status]}
                      onClick={() => {
                        setSelected(key);
                        setPane("object");
                      }}
                      className={`flex w-full items-center gap-2 px-3 py-1 text-left ${active ? "bg-accent/20" : "hover:bg-white/5"}`}
                    >
                      <KindIcon kind={o.kind} className={o.kind === "view" ? "shrink-0 text-warning/80" : "shrink-0 text-muted"} />
                      <span className="min-w-0 flex-1 truncate">{o.name}</span>
                      <span className={`shrink-0 rounded border px-1 text-[10px] ${STATUS_CLASS[o.status]}`}>{STATUS_LABEL[o.status]}</span>
                    </button>
                  </li>
                );
              })}
              {objects.length === 0 && <li className="px-3 py-1 text-xs text-muted">{compared.result.objects.length ? "Nothing differs." : "No tables or views."}</li>}
            </ul>
            <label className="flex items-center gap-2 border-t border-border px-3 py-2 text-xs text-muted">
              <input type="checkbox" checked={showSame} onChange={(e) => setShowSame(e.target.checked)} />
              Show unchanged objects
            </label>
          </div>

          <div className="flex min-w-0 flex-1 flex-col">
            <div role="tablist" aria-label="Compare views" className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1">
              {(["object", "script"] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  role="tab"
                  aria-selected={pane === p}
                  disabled={p === "object" && !current}
                  onClick={() => setPane(p)}
                  className={`rounded px-2 py-1 text-xs disabled:opacity-40 ${pane === p ? "bg-white/10 text-text" : "text-muted hover:text-text"}`}
                >
                  {p === "object" ? (current ? `${current.kind === "view" ? "View" : "Table"} ${current.name}` : "Object") : `Migration script (${compared.result.statements})`}
                </button>
              ))}
              {run.state === "running" && <Spinner className="ml-2 text-muted" />}
            </div>

            {pane === "object" && current ? (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="grid shrink-0 grid-cols-2 border-b border-border text-xs text-muted">
                  <p className="truncate px-3 py-1" title="What the target has now">
                    {targetName} now{current.targetDdl === undefined && " (doesn't exist)"}
                  </p>
                  <p className="truncate px-3 py-1" title="What the script makes it">
                    {compared.sourceName}
                    {current.sourceDdl === undefined && " (doesn't exist)"}
                    {current.summary && <span className="text-warning"> · {current.summary}</span>}
                  </p>
                </div>
                <DiffEditor original={current.targetDdl ?? ""} modified={current.sourceDdl ?? ""} language={language} />
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
                  <Button onClick={() => void copyScript(compared.result.script)}>Copy</Button>
                  <Button
                    onClick={() => onOpenQuery(compared.result.script)}
                    disabled={compared.result.statements === 0 || connection.readOnly}
                    title={connection.readOnly ? `"${connection.name}" is read-only, so the script can't run on it.` : undefined}
                  >
                    Open in query editor
                  </Button>
                  <span className="text-xs text-muted">
                    {connection.readOnly
                      ? `"${connection.name}" is read-only: copy the script to run it elsewhere.`
                      : "Runs as one transaction: all of it, or nothing. Statements that drop data ask you to confirm."}
                  </span>
                </div>
                {compared.result.warnings.length > 0 && (
                  <div className="shrink-0 px-3 pb-3">
                    <Alert tone="warning" title={compared.result.warnings.length === 1 ? "Before you run it" : `Before you run it (${compared.result.warnings.length})`}>
                      {compared.result.warnings.map((w) => `• ${w}`).join("\n")}
                    </Alert>
                  </div>
                )}
                <ScriptView text={compared.result.script} language={language} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const editorOptions = {
  theme: "tessera",
  automaticLayout: true,
  readOnly: true,
  minimap: { enabled: false },
  fontSize: 13,
  fontFamily: "ui-monospace, 'Cascadia Code', Consolas, monospace",
  scrollBeyondLastLine: false,
} as const;

/** Two versions of some DDL side by side, the target's on the left. */
function DiffEditor({ original, modified, language }: { original: string; modified: string; language: string }) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);

  useEffect(() => {
    if (!host.current) return;
    editor.current = monaco.editor.createDiffEditor(host.current, { ...editorOptions, originalEditable: false, renderSideBySide: true, renderOverviewRuler: false });
    return () => {
      const models = editor.current?.getModel();
      editor.current?.dispose();
      models?.original.dispose();
      models?.modified.dispose();
      editor.current = null;
    };
  }, []);

  useEffect(() => {
    const diff = editor.current;
    if (!diff) return;
    const old = diff.getModel();
    diff.setModel({ original: monaco.editor.createModel(original, language), modified: monaco.editor.createModel(modified, language) });
    old?.original.dispose();
    old?.modified.dispose();
  }, [original, modified, language]);

  return <div ref={host} className="min-h-0 flex-1" />;
}

/** The migration script, read-only (it opens in a query tab for editing and running). */
function ScriptView({ text, language }: { text: string; language: string }) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);

  useEffect(() => {
    if (!host.current) return;
    editor.current = monaco.editor.create(host.current, { ...editorOptions, value: "", language, wordWrap: "on" });
    return () => {
      editor.current?.getModel()?.dispose();
      editor.current?.dispose();
      editor.current = null;
    };
  }, [language]);

  useEffect(() => {
    editor.current?.setValue(text);
  }, [text, language]);

  return <div ref={host} className="min-h-0 flex-1" />;
}
