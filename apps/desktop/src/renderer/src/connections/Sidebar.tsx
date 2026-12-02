import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ConnectionSummary, EngineInfo } from "../../../shared/ipc";
import { Button, Spinner } from "../components/ui";
import { EngineBadge } from "./EngineBadge";
import { connectionSubtitle } from "./form-model";
import type { ConnectionStatus } from "./useConnections";

export interface SidebarProps {
  connections: ConnectionSummary[];
  engineById: Map<string, EngineInfo>;
  statusOf: (id: string) => ConnectionStatus;
  selectedId: string | null;
  renamingId: string | null;
  warning?: string | undefined;
  onSelect: (id: string) => void;
  onConnect: (id: string) => void;
  onMenu: (id: string, x: number, y: number) => void;
  onRename: (id: string, name: string) => void;
  onCancelRename: () => void;
  onStartRename: (id: string) => void;
  onDelete: (id: string) => void;
  onNew: () => void;
  onSettings: () => void;
  /** Shown at the bottom, e.g. update progress. */
  footer?: ReactNode;
}

export function Sidebar(props: SidebarProps) {
  const { connections, warning, onNew, onSettings, footer } = props;
  return (
    <aside className="flex w-72 shrink-0 flex-col border-r border-border bg-panel">
      <div className="flex items-center justify-between px-4 pb-2 pt-4">
        <h1 className="text-lg font-semibold tracking-tight">Tessera</h1>
        <div className="flex items-center">
          <Button variant="ghost" className="px-2" onClick={onSettings} aria-label="Settings" title="Settings">
            <span aria-hidden className="text-base leading-none">
              ⚙
            </span>
          </Button>
          <Button variant="ghost" className="px-2" onClick={onNew} aria-label="New connection" title="New connection">
            <span aria-hidden className="text-lg leading-none">
              +
            </span>
          </Button>
        </div>
      </div>
      {warning && (
        <p role="status" className="mx-3 mb-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
          {warning}
        </p>
      )}
      <h2 className="px-4 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-muted">Connections</h2>
      {connections.length === 0 ? (
        <p className="flex-1 px-4 py-2 text-sm text-muted">No connections yet.</p>
      ) : (
        <ul className="flex-1 overflow-y-auto px-2 pb-4" aria-label="Connections">
          {connections.map((c) => (
            <ConnectionItem key={c.id} connection={c} {...props} />
          ))}
        </ul>
      )}
      {footer}
    </aside>
  );
}

function ConnectionItem({
  connection: c,
  engineById,
  statusOf,
  selectedId,
  renamingId,
  onSelect,
  onConnect,
  onMenu,
  onRename,
  onCancelRename,
  onStartRename,
  onDelete,
}: SidebarProps & { connection: ConnectionSummary }) {
  const status = statusOf(c.id);
  const engine = engineById.get(c.engine);
  const selected = selectedId === c.id;

  return (
    <li className="group relative">
      {c.color && <span aria-hidden className="absolute inset-y-1 left-0 w-1 rounded-full" style={{ background: c.color }} />}
      {renamingId === c.id ? (
        <RenameInput name={c.name} onSubmit={(name) => onRename(c.id, name)} onCancel={onCancelRename} />
      ) : (
        <button
          type="button"
          aria-current={selected ? "true" : undefined}
          data-connection-id={c.id}
          onClick={() => onSelect(c.id)}
          onDoubleClick={() => onConnect(c.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            onSelect(c.id);
            onMenu(c.id, e.clientX, e.clientY);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") onConnect(c.id);
            else if (e.key === "F2") onStartRename(c.id);
            else if (e.key === "Delete") onDelete(c.id);
            else if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
              const r = e.currentTarget.getBoundingClientRect();
              onMenu(c.id, r.left + 24, r.bottom);
            } else return;
            e.preventDefault();
          }}
          className={`flex w-full items-center gap-2.5 rounded-md py-2 pl-3 pr-8 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent ${
            selected ? "bg-white/10" : "hover:bg-white/5"
          }`}
        >
          <EngineBadge engine={c.engine} title={engine?.displayName ?? c.engine} />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-sm">{c.name}</span>
              {c.readOnly && (
                <span className="shrink-0 rounded border border-border px-1 text-[10px] uppercase text-muted" title="Read-only">
                  RO
                </span>
              )}
            </span>
            <span className="block truncate text-xs text-muted">{connectionSubtitle(c, engine)}</span>
          </span>
          <StatusDot status={status} />
        </button>
      )}
      {renamingId !== c.id && (
        <button
          type="button"
          aria-label={`Actions for ${c.name}`}
          title="Actions"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            onSelect(c.id);
            onMenu(c.id, r.left, r.bottom + 2);
          }}
          className={`absolute right-1 top-1/2 -translate-y-1/2 rounded px-1.5 text-muted hover:bg-white/10 hover:text-text focus-visible:opacity-100 group-hover:opacity-100 ${selected ? "opacity-100" : "opacity-0"}`}
        >
          ⋯
        </button>
      )}
    </li>
  );
}

const STATUS_LABEL: Record<ConnectionStatus["state"], string> = {
  closed: "Not connected",
  connecting: "Connecting",
  connected: "Connected",
  failed: "Couldn't connect",
};

function StatusDot({ status }: { status: ConnectionStatus }) {
  const label = STATUS_LABEL[status.state];
  if (status.state === "connecting") return <Spinner className="text-muted" />;
  if (status.state === "closed") return <span className="sr-only">{label}</span>;
  return (
    <span
      role="img"
      aria-label={label}
      title={status.state === "failed" ? status.error.message : label}
      className={`size-2 shrink-0 rounded-full ${status.state === "connected" ? "bg-success" : "bg-danger"}`}
    />
  );
}

function RenameInput({ name, onSubmit, onCancel }: { name: string; onSubmit: (name: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(name);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => ref.current?.select(), []);

  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const trimmed = value.trim();
    if (save && trimmed && trimmed !== name) onSubmit(trimmed);
    else onCancel();
  };

  return (
    <input
      ref={ref}
      aria-label="Connection name"
      value={value}
      maxLength={200}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") finish(false);
      }}
      className="my-1 w-full rounded-md border border-accent bg-bg px-3 py-1.5 text-sm outline-none"
    />
  );
}
