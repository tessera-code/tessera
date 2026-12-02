import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import type { FieldInfo, ObjectRef, RecordKey } from "@tessera/core";
import type { IpcError } from "../../../shared/ipc";
import { api } from "../api";
import { Button, Dialog, Spinner } from "../components/ui";
import { Alert } from "../connections/ConnectionForm";
import { toIpcError } from "../connections/useConnections";
import { plainRef } from "../navigator/useObjectTree";
import { documentText, newDocumentText, parseDocument, treeNode, type TreeNode } from "./document-model";

const JsonEditor = lazy(() => import("./JsonEditor"));

type Load = { state: "loading" } | { state: "error"; error: IpcError } | { state: "ready"; text: string };

/**
 * One document of a document database, as a tree or as Extended JSON to
 * edit. Saving replaces the whole document at once (not staged like grid
 * edits); new documents are inserted, and deleting asks first.
 */
export function DocumentDialog({
  connectionId,
  target,
  docKey,
  fields,
  readOnly,
  onDone,
  onClose,
}: {
  connectionId: string;
  target: ObjectRef;
  /** The document to open; absent to create a new one. */
  docKey?: RecordKey | undefined;
  /** The collection's fields, for a new document's starting text. */
  fields: readonly FieldInfo[];
  readOnly: boolean;
  /** After a save, insert or delete: what happened, for a notice. */
  onDone: (message: string) => void;
  onClose: () => void;
}) {
  const isNew = docKey === undefined;
  // Only the reference goes over IPC, not the tree node it may be.
  const ref = plainRef(target);
  const [load, setLoad] = useState<Load>(isNew ? { state: "ready", text: newDocumentText(fields) } : { state: "loading" });
  const [text, setText] = useState(isNew ? newDocumentText(fields) : "");
  const [view, setView] = useState<"tree" | "json">(isNew && !readOnly ? "json" : "tree");
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [failure, setFailure] = useState<IpcError | null>(null);
  const [confirm, setConfirm] = useState<"delete" | "discard" | null>(null);

  useEffect(() => {
    if (isNew) return;
    let live = true;
    api.db.getDocument(connectionId, ref, docKey).then(
      (doc) => {
        if (!live) return;
        const t = documentText(doc);
        setLoad({ state: "ready", text: t });
        setText(t);
      },
      (err: unknown) => live && setLoad({ state: "error", error: toIpcError(err) }),
    );
    return () => {
      live = false;
    };
    // Loaded once per dialog.
  }, []);

  const parsed = useMemo(() => parseDocument(text), [text]);
  const original = load.state === "ready" ? load.text : "";
  const changed = text !== original;
  const canSave = !readOnly && load.state === "ready" && parsed.ok && (changed || isNew) && busy === null;

  const save = async () => {
    if (!canSave || !parsed.ok) return;
    setBusy("save");
    setFailure(null);
    try {
      if (isNew) {
        await api.db.insertDocument(connectionId, ref, parsed.value);
        onDone("Document added");
      } else {
        await api.db.replaceDocument(connectionId, ref, docKey, parsed.value);
        onDone("Document saved");
      }
    } catch (err) {
      setFailure(toIpcError(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (isNew) return;
    setBusy("delete");
    setFailure(null);
    try {
      const { affected } = await api.db.delete(connectionId, ref, [docKey]);
      onDone(affected > 0 ? "Document deleted" : "The document was already gone");
    } catch (err) {
      setFailure(toIpcError(err));
      setConfirm(null);
    } finally {
      setBusy(null);
    }
  };

  const close = () => {
    if (busy) return;
    if (changed && !readOnly && load.state === "ready") setConfirm("discard");
    else onClose();
  };

  const name = target.path[target.path.length - 1] ?? "";
  const title = isNew ? `New document in ${name}` : `Document in ${name}`;

  return (
    <Dialog title={title} onClose={close} wide>
      <div className="flex items-center gap-3">
        <div role="tablist" aria-label="View" className="flex rounded-md border border-border p-0.5">
          {(["tree", "json"] as const).map((v) => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={view === v}
              onClick={() => setView(v)}
              className={`rounded px-2.5 py-0.5 text-xs ${view === v ? "bg-white/10 text-text" : "text-muted hover:text-text"}`}
            >
              {v === "tree" ? "Tree" : readOnly ? "JSON" : "Edit JSON"}
            </button>
          ))}
        </div>
        <span className="text-xs text-muted">
          {readOnly ? "Read-only connection." : "Extended JSON keeps types: { \"$oid\": … }, { \"$date\": … }, { \"$numberDecimal\": … }."}
        </span>
      </div>

      <div className="mt-3 h-[55vh] overflow-hidden rounded-md border border-border bg-bg">
        {load.state === "loading" ? (
          <div className="p-4">
            <Spinner className="text-muted" />
          </div>
        ) : load.state === "error" ? (
          <div className="p-4">
            <Alert tone="danger" title={load.error.message}>
              {load.error.detail}
            </Alert>
          </div>
        ) : view === "json" ? (
          <Suspense fallback={<Spinner className="m-4 text-muted" />}>
            <JsonEditor initialText={text} readOnly={readOnly} error={parsed.ok ? undefined : parsed} onChange={setText} onSave={() => void save()} />
          </Suspense>
        ) : parsed.ok ? (
          <div className="h-full overflow-auto p-2 font-mono text-xs">
            <Tree node={treeNode("", parsed.value)} depth={0} root />
          </div>
        ) : (
          <p className="p-4 text-sm text-muted">The JSON has a mistake, so the tree can't be shown. Fix it in Edit JSON.</p>
        )}
      </div>

      {view === "json" && !parsed.ok && load.state === "ready" && (
        <p role="alert" className="mt-2 text-xs text-danger">
          {parsed.message}
        </p>
      )}
      {failure && (
        <div className="mt-3">
          <Alert tone="danger" title={failure.message}>
            {failure.detail}
          </Alert>
        </div>
      )}

      {confirm === "delete" ? (
        <div className="mt-4 flex items-center justify-end gap-2" role="alert">
          <span className="mr-auto text-sm">Delete this document? This can't be undone.</span>
          <Button onClick={() => setConfirm(null)} disabled={busy !== null}>
            Keep it
          </Button>
          <Button variant="danger" autoFocus onClick={() => void remove()} disabled={busy !== null}>
            {busy === "delete" && <Spinner />}
            Delete
          </Button>
        </div>
      ) : confirm === "discard" ? (
        <div className="mt-4 flex items-center justify-end gap-2" role="alert">
          <span className="mr-auto text-sm">Discard your changes to this document?</span>
          <Button onClick={() => setConfirm(null)}>Keep editing</Button>
          <Button variant="danger" autoFocus onClick={onClose}>
            Discard
          </Button>
        </div>
      ) : (
        <div className="mt-4 flex items-center gap-2">
          {!isNew && !readOnly && load.state === "ready" && (
            <Button variant="ghost" className="text-danger" onClick={() => setConfirm("delete")} disabled={busy !== null}>
              Delete…
            </Button>
          )}
          <span className="flex-1" />
          <Button onClick={close} disabled={busy !== null}>
            {readOnly || (!changed && !isNew) ? "Close" : "Cancel"}
          </Button>
          {!readOnly && (
            <Button variant="primary" onClick={() => void save()} disabled={!canSave} title="Ctrl+S">
              {busy === "save" && <Spinner />}
              {isNew ? "Insert" : "Save"}
            </Button>
          )}
        </div>
      )}
    </Dialog>
  );
}

/** A document's fields as an expandable tree, with each value's type. */
function Tree({ node, depth, root = false }: { node: TreeNode; depth: number; root?: boolean }) {
  const [open, setOpen] = useState(depth < 2);
  const children = node.children ?? [];
  if (root) {
    return (
      <ul role="tree" aria-label="Document">
        {children.map((c) => (
          <Tree key={c.label} node={c} depth={1} />
        ))}
      </ul>
    );
  }
  const branch = node.children !== undefined;
  return (
    <li role="treeitem" aria-expanded={branch ? open : undefined} className="list-none">
      <div className="flex items-baseline gap-2 rounded px-1 py-0.5 hover:bg-white/5" style={{ paddingLeft: (depth - 1) * 16 + 4 }}>
        {branch ? (
          <button type="button" className="w-3 text-muted" aria-label={open ? "Collapse" : "Expand"} onClick={() => setOpen((o) => !o)}>
            {open ? "▾" : "▸"}
          </button>
        ) : (
          <span className="w-3" />
        )}
        <span className="text-[#7aa2ff]">{node.label}</span>
        {node.value !== undefined && <span className="min-w-0 truncate text-text" title={node.value}>{node.value}</span>}
        <span className="ml-auto shrink-0 pl-3 text-[10px] uppercase tracking-wide text-muted">{node.type}</span>
      </div>
      {branch && open && children.length > 0 && (
        <ul role="group">
          {children.map((c) => (
            <Tree key={c.label} node={c} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  );
}
