import { useState } from "react";
import type { ConnectionSummary, IpcError } from "../../../shared/ipc";
import { Button, Dialog, Spinner } from "../components/ui";
import { toIpcError } from "./useConnections";

export function DeleteDialog({
  connection,
  staged = 0,
  onConfirm,
  onClose,
}: {
  connection: ConnectionSummary;
  /** Unapplied edits in the connection's open tabs, which deleting discards. */
  staged?: number;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<IpcError | null>(null);
  return (
    <Dialog title={`Delete "${connection.name}"?`} onClose={() => !busy && onClose()}>
      <p className="text-sm text-muted">
        This removes the saved connection{connection.hasPassword ? " and its saved password" : ""} from Tessera. The database
        itself isn't changed.
      </p>
      {staged > 0 && (
        <p className="mt-2 text-sm text-warning">
          {staged === 1 ? "1 staged change hasn't" : `${staged} staged changes haven't`} been applied and will be discarded.
        </p>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-danger">{error.message}</p>}
      <div className="mt-5 flex justify-end gap-2">
        {/* Cancel comes first and takes focus, so Enter doesn't delete by accident. */}
        <Button autoFocus onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button
          variant="danger"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onConfirm();
            } catch (err) {
              setError(toIpcError(err));
              setBusy(false);
            }
          }}
        >
          {busy && <Spinner />}
          Delete
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * Asks for the password of a connection that has none saved. The main
 * process tries it; a wrong one keeps the dialog open with the error.
 */
export function PasswordDialog({
  connection,
  canSavePasswords,
  onSubmit,
  onClose,
}: {
  connection: ConnectionSummary;
  canSavePasswords: boolean;
  onSubmit: (password: string, save: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const [password, setPassword] = useState("");
  const [save, setSave] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<IpcError | null>(null);

  return (
    <Dialog title={`Connect to ${connection.name}`} onClose={() => !busy && onClose()}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await onSubmit(password, save);
          } catch (err) {
            setError(toIpcError(err));
            setBusy(false);
          }
        }}
      >
        <label htmlFor="connect-password" className="block text-sm font-medium">
          Password
        </label>
        <input
          id="connect-password"
          type="password"
          autoFocus
          autoComplete="off"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-invalid={error ? true : undefined}
          className="mt-1.5 w-full rounded-md border border-border bg-bg px-3 py-1.5 text-sm outline-none focus:border-accent"
        />
        {error && <p role="alert" className="mt-2 text-sm text-danger">{error.message}</p>}
        {canSavePasswords && (
          <label className="mt-3 flex items-center gap-2 text-sm">
            <input type="checkbox" className="accent-accent" checked={save} onChange={(e) => setSave(e.target.checked)} />
            Save password in the system keychain
          </label>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy && <Spinner />}
            Connect
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
