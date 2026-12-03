import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { KEY_TYPES, type KeyEntry, type KeyInput, type KeyType, type ObjectRef, type RecordKey } from "@tessera/core";
import type { IpcError } from "../../../shared/ipc";
import { api } from "../api";
import { Button, Dialog, Spinner } from "../components/ui";
import { Alert } from "../connections/ConnectionForm";
import { toIpcError } from "../connections/useConnections";
import { plainRef } from "../navigator/useObjectTree";
import { describeLength, groupPrefix, keyText, newKeyText, parseKeyText, parseTtl, TYPE_LABELS } from "./key-model";

const JsonEditor = lazy(() => import("./JsonEditor"));

type Load = { state: "loading" } | { state: "error"; error: IpcError } | { state: "ready"; entry?: KeyEntry };

const inputClass = "rounded-md border border-border bg-bg px-2 py-1 text-sm outline-none focus:border-accent";

/**
 * One key of a key-value store: its name, type, expiry and whole value, to
 * view or edit. Saving writes it at once (not staged like grid edits); new
 * keys can be of any type, and deleting asks first.
 */
export function KeyDialog({
  connectionId,
  target,
  rowKey,
  readOnly,
  onDone,
  onClose,
}: {
  connectionId: string;
  /** The key group the grid shows. */
  target: ObjectRef;
  /** The key to open, as the grid identifies it; absent to create one. */
  rowKey?: RecordKey | undefined;
  readOnly: boolean;
  /** After a save or delete: what happened, for a notice. */
  onDone: (message: string) => void;
  onClose: () => void;
}) {
  const isNew = rowKey === undefined;
  const ref = plainRef(target);
  const [load, setLoad] = useState<Load>(isNew ? { state: "ready" } : { state: "loading" });
  const [name, setName] = useState(isNew ? groupPrefix(target) : "");
  const [type, setType] = useState<KeyType>("hash");
  const [ttlText, setTtlText] = useState("");
  const [text, setText] = useState(isNew ? newKeyText("hash") : "");
  const [original, setOriginal] = useState({ name: "", ttl: "", text: "" });
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [failure, setFailure] = useState<IpcError | null>(null);
  const [confirm, setConfirm] = useState<"delete" | "discard" | null>(null);

  useEffect(() => {
    if (isNew) return;
    let live = true;
    api.db.getKey(connectionId, ref, rowKey).then(
      (entry) => {
        if (!live) return;
        const t = entry.data ? keyText(entry.data) : "";
        const ttl = entry.ttl === null ? "" : String(entry.ttl);
        setLoad({ state: "ready", entry });
        setName(entry.name);
        if (entry.data) setType(entry.data.type);
        setTtlText(ttl);
        setText(t);
        setOriginal({ name: entry.name, ttl, text: t });
      },
      (err: unknown) => live && setLoad({ state: "error", error: toIpcError(err) }),
    );
    return () => {
      live = false;
    };
    // Loaded once per dialog.
  }, []);

  const entry = load.state === "ready" ? load.entry : undefined;
  const locked = readOnly || entry?.readOnly !== undefined || (!isNew && !entry?.data);
  const parsed = useMemo(() => parseKeyText(type, text, isNew), [type, text, isNew]);
  const ttl = parseTtl(ttlText);
  const changed = isNew || name !== original.name || ttlText !== original.ttl || text !== original.text;
  const problem = !name ? "A key needs a name." : !ttl.ok ? ttl.message : !parsed.ok ? parsed.message : undefined;
  const canSave = !locked && load.state === "ready" && changed && !problem && busy === null;

  const save = async () => {
    if (!canSave || !parsed.ok || !ttl.ok) return;
    const input: KeyInput = { name, data: parsed.data };
    if (isNew ? ttl.ttl !== null : ttlText !== original.ttl) input.ttl = ttl.ttl;
    setBusy("save");
    setFailure(null);
    try {
      const key = await api.db.putKey(connectionId, ref, rowKey, input);
      onDone(isNew ? (key ? "Key added" : "Key added (outside this group)") : key ? "Key saved" : "Key saved (renamed outside this group)");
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
      const { affected } = await api.db.delete(connectionId, ref, [rowKey]);
      onDone(affected > 0 ? "Key deleted" : "The key was already gone");
    } catch (err) {
      setFailure(toIpcError(err));
      setConfirm(null);
    } finally {
      setBusy(null);
    }
  };

  const close = () => {
    if (busy) return;
    if (changed && !isNew && !locked && load.state === "ready") setConfirm("discard");
    else if (isNew && (text !== newKeyText(type) || name !== groupPrefix(target))) setConfirm("discard");
    else onClose();
  };

  const group = target.path[target.path.length - 1] ?? "";
  const title = isNew ? `New key in ${group}` : `Key in ${group}`;
  const jsonError = !parsed.ok && parsed.line !== undefined ? { message: parsed.message, line: parsed.line, column: parsed.column ?? 1 } : undefined;

  return (
    <Dialog title={title} onClose={close} wide>
      {load.state === "loading" ? (
        <Spinner className="text-muted" />
      ) : load.state === "error" ? (
        <Alert tone="danger" title={load.error.message}>
          {load.error.detail}
        </Alert>
      ) : (
        <>
          <div className="grid grid-cols-[1fr_auto_auto] items-end gap-3">
            <label className="flex flex-col gap-1 text-xs text-muted">
              Name
              <input className={`${inputClass} font-mono`} value={name} onChange={(e) => setName(e.target.value)} readOnly={locked} spellCheck={false} autoFocus={isNew} />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted">
              Type
              {isNew ? (
                <select
                  className={inputClass}
                  value={type}
                  onChange={(e) => {
                    const next = e.target.value as KeyType;
                    // A new key's untouched example follows the type.
                    if (text === newKeyText(type)) setText(newKeyText(next));
                    setType(next);
                  }}
                >
                  {KEY_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {TYPE_LABELS[t]}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="py-1 text-sm text-text">{entry?.data ? TYPE_LABELS[entry.data.type] : entry?.typeName}</span>
              )}
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted">
              TTL (seconds)
              <input className={`${inputClass} w-32`} value={ttlText} onChange={(e) => setTtlText(e.target.value)} readOnly={locked} placeholder="No expiry" inputMode="numeric" />
            </label>
          </div>
          <p className="mt-2 text-xs text-muted">
            {entry?.readOnly ??
              (readOnly
                ? "Read-only connection."
                : type === "string"
                  ? "The value is saved exactly as typed."
                  : type === "zset"
                    ? 'Members with their scores: { "member": 1.5 }. Scores can also be "inf" or "-inf".'
                    : type === "stream"
                      ? 'Entries can be added (with the ID "*") or removed, but not changed.'
                      : "Values are text, in double quotes.")}
            {entry && ` · ${describeLength(entry.typeName, entry.length)}`}
          </p>

          <div className="mt-2 h-[50vh] overflow-hidden rounded-md border border-border bg-bg">
            {type === "string" || (!isNew && !entry?.data) ? (
              <textarea
                aria-label="Value"
                className="size-full resize-none bg-transparent p-3 font-mono text-sm outline-none"
                value={text}
                onChange={(e) => setText(e.target.value)}
                readOnly={locked}
                spellCheck={false}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    void save();
                  }
                }}
              />
            ) : (
              <Suspense fallback={<Spinner className="m-4 text-muted" />}>
                {/* A new key's editor starts over when its type changes. */}
                <JsonEditor key={isNew ? type : "value"} initialText={text} readOnly={locked} error={jsonError} onChange={setText} onSave={() => void save()} />
              </Suspense>
            )}
          </div>
          {!locked && problem && changed && (
            <p role="alert" className="mt-2 text-xs text-danger">
              {problem}
            </p>
          )}
        </>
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
          <span className="mr-auto text-sm">Delete this key? This can't be undone.</span>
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
          <span className="mr-auto text-sm">Discard your changes to this key?</span>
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
            {locked || (!changed && !isNew) ? "Close" : "Cancel"}
          </Button>
          {!locked && (
            <Button variant="primary" onClick={() => void save()} disabled={!canSave} title="Ctrl+S">
              {busy === "save" && <Spinner />}
              {isNew ? "Add" : "Save"}
            </Button>
          )}
        </div>
      )}
    </Dialog>
  );
}
