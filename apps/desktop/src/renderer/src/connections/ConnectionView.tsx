import { useEffect, useState } from "react";
import type { Namespace } from "@tessera/core";
import type { ConnectionSummary, EngineInfo, IpcError } from "../../../shared/ipc";
import { api } from "../api";
import { Button, Spinner } from "../components/ui";
import { Alert } from "./ConnectionForm";
import { EngineBadge } from "./EngineBadge";
import { connectionSubtitle } from "./form-model";
import { toIpcError, type ConnectionStatus } from "./useConnections";

/**
 * The selected connection: its status, connect / disconnect, and once
 * connected, the databases on the server. Browsing inside them comes with the
 * navigator.
 */
export function ConnectionView({
  connection: c,
  engine,
  status,
  onConnect,
  onDisconnect,
  onEdit,
}: {
  connection: ConnectionSummary;
  engine: EngineInfo | undefined;
  status: ConnectionStatus;
  onConnect: () => void;
  onDisconnect: () => void;
  onEdit: () => void;
}) {
  return (
    <div className="flex flex-1 flex-col">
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

      <div className="flex-1 overflow-y-auto px-6 py-5">
        {status.state === "failed" && (
          <Alert tone="danger" title={status.error.message}>
            {status.error.detail}
          </Alert>
        )}
        {status.state === "closed" && <p className="text-sm text-muted">Not connected. Double-click a connection, or press Connect.</p>}
        {status.state === "connecting" && <p className="text-sm text-muted">Connecting…</p>}
        {status.state === "connected" && <Databases connectionId={c.id} />}
      </div>
    </div>
  );
}

function Databases({ connectionId }: { connectionId: string }) {
  const [databases, setDatabases] = useState<Namespace[] | null>(null);
  const [error, setError] = useState<IpcError | null>(null);

  useEffect(() => {
    let current = true;
    api.db
      .listNamespaces(connectionId)
      .then((list) => current && setDatabases(list))
      .catch((err: unknown) => current && setError(toIpcError(err)));
    return () => {
      current = false;
    };
  }, [connectionId]);

  if (error) return <Alert tone="danger" title={error.message}>{error.detail}</Alert>;
  if (!databases) return <Spinner className="text-muted" />;
  return (
    <section aria-labelledby="databases-heading">
      <h3 id="databases-heading" className="text-xs font-medium uppercase tracking-wide text-muted">
        Databases
      </h3>
      {databases.length === 0 ? (
        <p className="mt-2 text-sm text-muted">This server has no databases you can see.</p>
      ) : (
        <ul className="mt-2 divide-y divide-border rounded-md border border-border">
          {databases.map((db) => (
            <li key={db.path.join("/")} className="px-3 py-2 font-mono text-sm">
              {db.path[db.path.length - 1]}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
