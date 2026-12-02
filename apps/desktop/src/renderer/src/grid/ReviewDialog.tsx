import { useEffect, useState } from "react";
import type { ObjectRef } from "@tessera/core";
import type { ApplyChangesResult, IpcError } from "../../../shared/ipc";
import { api } from "../api";
import { Alert } from "../connections/ConnectionForm";
import { toIpcError } from "../connections/useConnections";
import { Button, Dialog, Spinner } from "../components/ui";
import { plainRef } from "../navigator/useObjectTree";
import { changeCount, describeChanges, toChangeSet, type Edits } from "./edits";

/**
 * Shows exactly what applying the staged edits will run, then applies them.
 * Engines that can't show statements get a plain list of the changes.
 */
export function ReviewDialog({
  connectionId,
  target,
  edits,
  transactional,
  onApplied,
  onClose,
}: {
  connectionId: string;
  target: ObjectRef;
  edits: Edits;
  transactional: boolean;
  /** Called after applying, with the result (which may list failed changes). */
  onApplied: (result: ApplyChangesResult) => void;
  onClose: () => void;
}) {
  const [statements, setStatements] = useState<string[] | null | undefined>(undefined);
  const [previewError, setPreviewError] = useState<IpcError | null>(null);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<IpcError | null>(null);
  const [result, setResult] = useState<ApplyChangesResult | null>(null);
  const count = changeCount(edits);
  const lines = describeChanges(edits);

  useEffect(() => {
    let current = true;
    api.db.previewChanges(connectionId, plainRef(target), toChangeSet(edits)).then(
      (s) => current && setStatements(s),
      (err: unknown) => {
        if (!current) return;
        setPreviewError(toIpcError(err));
        setStatements(null);
      },
    );
    return () => {
      current = false;
    };
    // The dialog previews the edits it was opened with.
  }, []);

  const apply = async () => {
    setApplying(true);
    setError(null);
    try {
      const applied = await api.db.applyChanges(connectionId, plainRef(target), toChangeSet(edits));
      onApplied(applied);
      if (applied.failures.length === 0) onClose();
      else setResult(applied);
    } catch (err) {
      setError(toIpcError(err));
    } finally {
      setApplying(false);
    }
  };

  if (result) {
    const ok = result.deleted + result.updated + result.inserted;
    return (
      <Dialog title="Some changes couldn't be applied" onClose={onClose} wide>
        <p className="text-sm text-muted">
          {ok} {ok === 1 ? "change was" : "changes were"} applied.{" "}
          {result.failures.length === 1 ? "This one failed and is" : `These ${result.failures.length} failed and are`} still staged:
        </p>
        <ul className="mt-3 max-h-[50vh] space-y-2 overflow-auto text-sm">
          {result.failures.map((f) => (
            <li key={`${f.kind}-${f.index}`} className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2">
              <span className="font-medium capitalize">{f.kind}</span> #{f.index + 1}: {f.error.message}
            </li>
          ))}
        </ul>
        <div className="mt-5 flex justify-end">
          <Button variant="primary" autoFocus onClick={onClose}>
            Close
          </Button>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog title={`Apply ${count} ${count === 1 ? "change" : "changes"}?`} onClose={() => !applying && onClose()} wide>
      <p className="text-sm text-muted">
        {transactional
          ? "These statements run in one transaction: either all of them succeed or nothing changes."
          : "This database has no transactions, so each change is applied on its own. If one fails, the others still apply."}
      </p>
      <div className="mt-3 max-h-[50vh] overflow-auto rounded-md border border-border bg-bg p-3">
        {statements === undefined ? (
          <Spinner className="text-muted" />
        ) : (
          <pre className="whitespace-pre-wrap break-all font-mono text-xs leading-relaxed">{(statements ?? lines).join("\n")}</pre>
        )}
      </div>
      {statements && <p className="mt-2 text-xs text-muted">Values are shown inline for reading; they are sent to the database as parameters.</p>}
      {previewError && <p className="mt-2 text-xs text-warning">Couldn't build the statements ({previewError.message}), so the changes are listed instead.</p>}
      {error && (
        <Alert tone="danger" title={error.message}>
          {transactional ? "Nothing was changed. Fix the edit and try again." : error.detail}
        </Alert>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <Button onClick={onClose} disabled={applying}>
          Cancel
        </Button>
        <Button variant="primary" autoFocus onClick={() => void apply()} disabled={applying || statements === undefined}>
          {applying && <Spinner />}
          Apply
        </Button>
      </div>
    </Dialog>
  );
}
