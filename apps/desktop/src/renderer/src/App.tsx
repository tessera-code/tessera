import { useCallback, useEffect, useRef, useState } from "react";
import type { AppInfo, ConnectionSummary, EngineInfo, IpcError } from "../../shared/ipc";
import type { HostKeyInfo } from "@tessera/core";
import { api, ApiError, events } from "./api";
import { Button, Dialog, Menu, Spinner, type MenuItem } from "./components/ui";
import { ConnectionForm } from "./connections/ConnectionForm";
import { ConnectionView } from "./connections/ConnectionView";
import { DeleteDialog, HostKeyDialog, isHostKeyError, PasswordDialog } from "./connections/dialogs";
import { changesConnection, toInput, toPatch, unsavedPassword, unsavedSshPassword, type FormState } from "./connections/form-model";
import { Sidebar } from "./connections/Sidebar";
import { supportedSentence } from "./connections/supported";
import { toIpcError, useConnections } from "./connections/useConnections";
import { SettingsDialog, UpdateFooter, useUpdates } from "./settings/Updates";

/** Passwords typed while connecting, used instead of saved ones (or because none is saved). */
type Secrets = { password?: string | undefined; sshPassword?: string | undefined };

type View = { kind: "welcome" } | { kind: "new" } | { kind: "edit"; id: string } | { kind: "connection"; id: string };

/** App shell: saved connections on the left, the selected connection or form on the right. */
export function App() {
  const connections = useConnections();
  const { list, engines, engineById, statusOf } = connections;
  const [view, setView] = useState<View>({ kind: "welcome" });
  const updates = useUpdates();
  const [settingsOpen, setSettingsOpen] = useState(false);
  // "Check for Updates…" in the app menu opens Settings, where the check's progress shows.
  useEffect(() => events.onShowUpdates(() => setSettingsOpen(true)), []);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ConnectionSummary | null>(null);
  const [asking, setAsking] = useState<{ kind: "database" | "ssh"; connection: ConnectionSummary; secrets: Secrets } | null>(null);
  const [checkingHostKey, setCheckingHostKey] = useState<{ connection: ConnectionSummary; error: IpcError & { hostKey: HostKeyInfo }; secrets: Secrets } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const all = list?.connections ?? [];
  const find = (id: string) => all.find((c) => c.id === id);
  const selectedId = view.kind === "connection" || view.kind === "edit" ? view.id : null;

  // A connection that disappears (deleted) takes its view with it.
  useEffect(() => {
    if (list && selectedId && !list.connections.some((c) => c.id === selectedId)) setView({ kind: "welcome" });
  }, [list, selectedId]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(timer);
  }, [toast]);

  const report = useCallback((err: unknown) => setToast(toIpcError(err).message), []);

  /**
   * Asks the user for what connecting `c` needs next, when `err` is
   * something they can supply: trusting the SSH server's key, or a password
   * that isn't saved. False when it isn't.
   */
  const askFor = (c: ConnectionSummary, err: unknown, secrets: Secrets): boolean => {
    if (!(err instanceof ApiError)) return false;
    const error = toIpcError(err);
    if (isHostKeyError(error)) {
      setAsking(null);
      setCheckingHostKey({ connection: c, error, secrets });
      return true;
    }
    // A key without a saved passphrase only needs one when loading it says so.
    const sshNeedsSecret = c.ssh !== undefined && (c.ssh.privateKeyPath === undefined || /passphrase/i.test(error.message));
    if (error.code === "ssh-auth-failed" && sshNeedsSecret && !c.hasSshPassword && secrets.sshPassword === undefined) {
      setAsking({ kind: "ssh", connection: c, secrets });
      return true;
    }
    if (error.code === "auth-failed" && engineById.get(c.engine)?.usesPassword && !c.hasPassword && secrets.password === undefined) {
      setAsking({ kind: "database", connection: c, secrets });
      return true;
    }
    return false;
  };

  /**
   * Connects. A connection without a saved password is first tried without
   * one (servers may not need it); if the server wants one, the user is asked.
   */
  const connect = async (target: string | ConnectionSummary, secrets: Secrets = {}) => {
    const c = typeof target === "string" ? find(target) : target;
    if (!c) return;
    const id = c.id;
    setView({ kind: "connection", id });
    try {
      await connections.open(id, secrets.password, secrets.sshPassword);
    } catch (err) {
      if (askFor(c, err, secrets)) connections.setStatus(id, { state: "closed" });
    }
  };

  // Staged (unapplied) edits per connection. Anything that would drop them asks first.
  const [dirty, setDirty] = useState<Record<string, number>>({});
  const totalDirty = Object.values(dirty).reduce((a, b) => a + b, 0);
  const dirtyHandlers = useRef(new Map<string, (n: number) => void>());
  /** A stable callback per connection, so its workspace doesn't re-report on every render. */
  const onDirtyFor = (id: string) => {
    let handler = dirtyHandlers.current.get(id);
    if (!handler) {
      handler = (n: number) => setDirty((d) => (d[id] === n ? d : { ...d, [id]: n }));
      dirtyHandlers.current.set(id, handler);
    }
    return handler;
  };
  const [discardPrompt, setDiscardPrompt] = useState<{ count: number; action: string; resolve: (ok: boolean) => void } | null>(null);
  /** Resolves true when there's nothing to lose, or the user agrees to discard the staged edits. */
  const confirmDiscard = (id: string, action: string): Promise<boolean> => {
    const count = dirty[id] ?? 0;
    if (count === 0) return Promise.resolve(true);
    return new Promise((resolve) => setDiscardPrompt({ count, action, resolve }));
  };
  const answerDiscard = (ok: boolean) => {
    discardPrompt?.resolve(ok);
    setDiscardPrompt(null);
  };

  // Closing the window with staged edits asks first (the main process shows the dialog).
  useEffect(() => {
    window.onbeforeunload =
      totalDirty > 0
        ? (e) => {
            e.preventDefault();
            return "";
          }
        : null;
  }, [totalDirty]);

  const disconnect = async (id: string) => {
    if (!(await confirmDiscard(id, "Disconnecting"))) return;
    await connections.close(id).catch(report);
  };

  const submitForm = async (form: FormState, engine: EngineInfo, andConnect: boolean) => {
    const existing = view.kind === "edit" ? find(view.id) : undefined;
    const patch = existing ? toPatch(form, engine, existing) : undefined;
    if (existing && patch && statusOf(existing.id).state === "connected" && changesConnection(existing, patch)) {
      if (!(await confirmDiscard(existing.id, "Saving these settings reconnects, which"))) return;
    }
    const saved = existing && patch ? await connections.update(existing.id, patch) : await connections.create(toInput(form, engine));
    setView({ kind: "connection", id: saved.id });
    if (andConnect) void connect(saved, { password: unsavedPassword(form, engine), sshPassword: unsavedSshPassword(form, engine) });
  };

  const rename = async (id: string, name: string) => {
    setRenamingId(null);
    await connections.update(id, { name }).catch(report);
  };

  const duplicate = async (id: string) => {
    try {
      const copy = await connections.duplicate(id);
      setView({ kind: "connection", id: copy.id });
      setRenamingId(copy.id);
    } catch (err) {
      report(err);
    }
  };

  const menuItems = (c: ConnectionSummary): MenuItem[] => {
    const status = statusOf(c.id);
    return [
      status.state === "connected"
        ? { label: "Disconnect", onSelect: () => void disconnect(c.id) }
        : { label: "Connect", onSelect: () => void connect(c.id), disabled: status.state === "connecting", shortcut: "Enter" },
      { label: "Edit…", onSelect: () => setView({ kind: "edit", id: c.id }) },
      { label: "Rename", onSelect: () => setRenamingId(c.id), shortcut: "F2" },
      { label: "Duplicate", onSelect: () => void duplicate(c.id) },
      { label: "Delete…", onSelect: () => setDeleting(c), danger: true, shortcut: "Del" },
    ];
  };

  if (!list) {
    return (
      <div className="flex h-full items-center justify-center">
        {connections.loadError ? (
          <div className="text-center">
            <p className="text-danger">{connections.loadError.message}</p>
            <Button className="mt-4" onClick={() => void connections.reload()}>
              Try again
            </Button>
          </div>
        ) : (
          <Spinner className="text-muted" />
        )}
      </div>
    );
  }

  const selected = selectedId ? find(selectedId) : undefined;
  const menuConnection = menu ? find(menu.id) : undefined;

  return (
    <div className="flex h-full">
      <Sidebar
        connections={all}
        engineById={engineById}
        statusOf={statusOf}
        selectedId={selectedId}
        renamingId={renamingId}
        warning={list.warning}
        onSelect={(id) => setView({ kind: "connection", id })}
        onConnect={(id) => void connect(id)}
        onMenu={(id, x, y) => setMenu({ id, x, y })}
        onRename={(id, name) => void rename(id, name)}
        onCancelRename={() => setRenamingId(null)}
        onStartRename={setRenamingId}
        onDelete={(id) => setDeleting(find(id) ?? null)}
        onNew={() => setView({ kind: "new" })}
        onSettings={() => setSettingsOpen(true)}
        footer={<UpdateFooter status={updates} />}
      />
      {settingsOpen && <SettingsDialog status={updates} onClose={() => setSettingsOpen(false)} />}
      <main className="flex min-w-0 flex-1 flex-col overflow-y-auto">
        {view.kind === "new" || (view.kind === "edit" && selected) ? (
          engines.length === 0 ? (
            <p className="m-auto text-muted">This build has no database adapters.</p>
          ) : (
            <ConnectionForm
              key={view.kind === "edit" ? view.id : "new"}
              engines={engines}
              existing={view.kind === "edit" ? selected : undefined}
              canSavePasswords={list.canSavePasswords}
              onSubmit={submitForm}
              onCancel={() => setView(selected ? { kind: "connection", id: selected.id } : { kind: "welcome" })}
            />
          )
        ) : view.kind === "connection" && selected ? null : (
          <Welcome hasConnections={all.length > 0} supported={supportedSentence(engines)} onNew={() => setView({ kind: "new" })} />
        )}
        {/* Open connections stay mounted while you look at another one, keeping their tabs and staged edits. */}
        {all
          .filter((c) => statusOf(c.id).state === "connected" || c.id === selected?.id)
          .map((c) => (
            <div key={c.id} hidden={!(view.kind === "connection" && c.id === selected?.id)} className="flex min-h-0 flex-1 flex-col">
              <ConnectionView
                connection={c}
                engine={engineById.get(c.engine)}
                status={statusOf(c.id)}
                onConnect={() => void connect(c.id)}
                onDisconnect={() => void disconnect(c.id)}
                onEdit={() => setView({ kind: "edit", id: c.id })}
                onDirtyChange={onDirtyFor(c.id)}
                peers={all.filter((p) => p.engine === c.engine && (p.id === c.id || statusOf(p.id).state === "connected"))}
              />
            </div>
          ))}
      </main>

      {menu && menuConnection && <Menu x={menu.x} y={menu.y} items={menuItems(menuConnection)} onClose={() => setMenu(null)} />}
      {deleting && (
        <DeleteDialog
          connection={deleting}
          staged={dirty[deleting.id] ?? 0}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await connections.remove(deleting.id);
            setDeleting(null);
          }}
        />
      )}
      {asking && (
        <PasswordDialog
          // A new dialog (and an empty field) when the database password is asked for after the SSH one.
          key={asking.kind}
          connection={asking.connection}
          label={asking.kind === "database" ? "Password" : asking.connection.ssh?.privateKeyPath ? "SSH key passphrase" : "SSH password"}
          canSavePasswords={list.canSavePasswords}
          onClose={() => setAsking(null)}
          onSubmit={async (value, save) => {
            const { connection: c, kind, secrets } = asking;
            const field = kind === "ssh" ? "sshPassword" : "password";
            const typed = { ...secrets, [field]: value };
            if (save) await connections.update(c.id, { [field]: value });
            try {
              await connections.open(c.id, typed.password, typed.sshPassword);
            } catch (err) {
              if (err instanceof ApiError && err.code === (kind === "ssh" ? "ssh-auth-failed" : "auth-failed")) {
                // Don't keep a password that didn't work.
                if (save) await connections.update(c.id, { [field]: null }).catch(() => undefined);
                throw err;
              }
              // It worked, but something else is needed (e.g. the database password after the SSH one).
              if (askFor(c, err, typed)) return;
              throw err;
            }
            setAsking(null);
          }}
        />
      )}
      {checkingHostKey && (
        <HostKeyDialog
          error={checkingHostKey.error}
          onClose={() => setCheckingHostKey(null)}
          onTrust={async () => {
            const { connection, error, secrets } = checkingHostKey;
            await api.ssh.trustHostKey(error.hostKey);
            setCheckingHostKey(null);
            void connect(connection, secrets);
          }}
        />
      )}
      {discardPrompt && (
        <Dialog title="Discard staged changes?" onClose={() => answerDiscard(false)}>
          <p className="text-sm text-muted">
            {discardPrompt.action} discards {discardPrompt.count === 1 ? "1 change that hasn't" : `${discardPrompt.count} changes that haven't`} been applied
            yet.
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button autoFocus onClick={() => answerDiscard(false)}>
              Keep editing
            </Button>
            <Button variant="danger" onClick={() => answerDiscard(true)}>
              Discard changes
            </Button>
          </div>
        </Dialog>
      )}
      {toast && (
        <div role="alert" className="fixed bottom-4 right-4 z-50 flex max-w-sm items-start gap-3 rounded-md border border-danger/40 bg-panel px-4 py-3 text-sm shadow-xl">
          <span className="flex-1">{toast}</span>
          <button type="button" aria-label="Dismiss" className="text-muted hover:text-text" onClick={() => setToast(null)}>
            ×
          </button>
        </div>
      )}
    </div>
  );
}

function Welcome({ hasConnections, supported, onNew }: { hasConnections: boolean; supported: string | null; onNew: () => void }) {
  const [info, setInfo] = useState<AppInfo | null>(null);
  useEffect(() => {
    api.app.getInfo().then(setInfo).catch(() => undefined);
  }, []);
  return (
    <div className="m-auto flex flex-col items-center gap-2 p-8 text-center">
      <p className="text-xl">{hasConnections ? "Pick a connection on the left." : "Connect to a database to get started."}</p>
      {supported && <p className="text-sm text-muted">{supported}</p>}
      <Button variant="primary" className="mt-4" onClick={onNew}>
        New connection
      </Button>
      {info && (
        <p className="mt-8 font-mono text-xs text-muted">
          v{info.version} · Electron {info.electron} · {info.platform}
        </p>
      )}
    </div>
  );
}
