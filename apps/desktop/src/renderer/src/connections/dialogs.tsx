import { useState } from "react";
import type { HostKeyInfo } from "@tessera/core";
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
 * Asks for the password of a connection that has none saved (or, with
 * `label`, its SSH password or key passphrase). The main process tries it;
 * a wrong one keeps the dialog open with the error.
 */
export function PasswordDialog({
  connection,
  label = "Password",
  canSavePasswords,
  onSubmit,
  onClose,
}: {
  connection: ConnectionSummary;
  label?: string;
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
          {label}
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
            Save {label.toLowerCase()} in the system keychain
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

/**
 * Shows an SSH server's host key from a `host-key-unknown` or
 * `host-key-changed` error, so the user can compare its fingerprint before
 * trusting it. `onTrust` trusts it and tries again.
 */
export function HostKeyDialog({ error, onTrust, onClose }: { error: IpcError & { hostKey: HostKeyInfo }; onTrust: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<IpcError | null>(null);
  const { host, port, type, fingerprint } = error.hostKey;
  const changed = error.code === "host-key-changed";
  const keyFile = `/etc/ssh/ssh_host_${type.includes("ed25519") ? "ed25519" : type.startsWith("ecdsa") ? "ecdsa" : "rsa"}_key.pub`;
  return (
    <Dialog title={changed ? "The SSH server's key has changed" : "Trust this SSH server?"} onClose={() => !busy && onClose()}>
      <p className={`text-sm ${changed ? "text-danger" : "text-muted"}`}>{error.message}</p>
      <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        <dt className="text-muted">Server</dt>
        <dd>{port === 22 ? host : `${host}:${port}`}</dd>
        <dt className="text-muted">Key type</dt>
        <dd>{type}</dd>
        <dt className="text-muted">Fingerprint</dt>
        <dd className="select-all break-all font-mono text-xs leading-5">{fingerprint}</dd>
      </dl>
      <p className="mt-4 text-xs text-muted">
        To check it, run <code className="font-mono">ssh-keygen -lf {keyFile}</code> on the server, or ask its administrator for the fingerprint.
      </p>
      {failure && <p role="alert" className="mt-3 text-sm text-danger">{failure.message}</p>}
      <div className="mt-5 flex justify-end gap-2">
        <Button autoFocus onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button
          variant={changed ? "danger" : "primary"}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setFailure(null);
            try {
              await onTrust();
            } catch (err) {
              setFailure(toIpcError(err));
              setBusy(false);
            }
          }}
        >
          {busy && <Spinner />}
          {changed ? "Trust the new key" : "Trust and connect"}
        </Button>
      </div>
    </Dialog>
  );
}

/** Whether `error` asks the user to check an SSH host key (see HostKeyDialog). */
export function isHostKeyError(error: IpcError): error is IpcError & { hostKey: HostKeyInfo } {
  return (error.code === "host-key-unknown" || error.code === "host-key-changed") && error.hostKey !== undefined;
}
