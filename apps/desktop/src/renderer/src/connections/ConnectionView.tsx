import { useEffect, useState } from "react";
import type { ObjectRef } from "@tessera/core";
import type { ConnectionSummary, EngineInfo } from "../../../shared/ipc";
import { Button, Spinner } from "../components/ui";
import { Alert } from "./ConnectionForm";
import { EngineBadge } from "./EngineBadge";
import { connectionSubtitle } from "./form-model";
import { Navigator, type ObjectTab } from "../navigator/Navigator";
import { ObjectPanel } from "../navigator/ObjectPanel";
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
}: {
  connection: ConnectionSummary;
  engine: EngineInfo | undefined;
  status: ConnectionStatus;
  onConnect: () => void;
  onDisconnect: () => void;
  onEdit: () => void;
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
        <Workspace connection={c} />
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

/** An open connection: the object tree beside the opened object. */
function Workspace({ connection }: { connection: ConnectionSummary }) {
  const [opened, setOpened] = useState<{ target: ObjectRef; tab: ObjectTab } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const database = connection.options["database"];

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
    <div className="flex min-h-0 flex-1">
      <Navigator
        connectionId={connection.id}
        preferredDatabase={typeof database === "string" ? database : undefined}
        selected={opened?.target ?? null}
        onOpen={(target, tab) => setOpened({ target, tab })}
        onCopy={copy}
      />
      {opened ? (
        <ObjectPanel
          connectionId={connection.id}
          target={opened.target}
          tab={opened.tab}
          onTab={(tab) => setOpened({ ...opened, tab })}
        />
      ) : (
        <p className="m-auto p-8 text-center text-sm text-muted">Pick a table on the left to see its data and structure.</p>
      )}
      <p role="status" aria-live="polite" className="pointer-events-none fixed bottom-4 left-1/2 -translate-x-1/2">
        {notice && <span className="rounded-md border border-border bg-panel px-3 py-1.5 text-sm shadow-lg">{notice}</span>}
      </p>
    </div>
  );
}
