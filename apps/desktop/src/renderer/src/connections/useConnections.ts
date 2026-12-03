import { useCallback, useEffect, useMemo, useState } from "react";
import type { ConnectionInput, ConnectionList, ConnectionPatch, ConnectionSummary, EngineInfo, IpcError, SessionInfo } from "../../../shared/ipc";
import { api, ApiError } from "../api";

export type ConnectionStatus =
  | { state: "closed" }
  | { state: "connecting" }
  | { state: "connected"; session: SessionInfo }
  | { state: "failed"; error: IpcError };

const CLOSED: ConnectionStatus = { state: "closed" };

/** Any thrown value as an error the UI can show. */
export function toIpcError(err: unknown): IpcError {
  if (err instanceof ApiError) {
    return { code: err.code, message: err.message, ...(err.detail ? { detail: err.detail } : {}), ...(err.hostKey ? { hostKey: err.hostKey } : {}) };
  }
  return { code: "internal", message: err instanceof Error ? err.message : String(err) };
}

/**
 * Saved connections, the engines this build supports, and which connections
 * are open. Every change goes through the main process; this keeps the UI's
 * copy in step with what it returns.
 */
export function useConnections() {
  const [list, setList] = useState<ConnectionList | null>(null);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [loadError, setLoadError] = useState<IpcError | null>(null);
  const [statuses, setStatuses] = useState<Record<string, ConnectionStatus>>({});

  const setStatus = useCallback((id: string, status: ConnectionStatus) => {
    setStatuses((s) => ({ ...s, [id]: status }));
  }, []);

  const reload = useCallback(async () => {
    try {
      const [nextList, nextEngines] = await Promise.all([api.connections.list(), api.db.engines()]);
      setList(nextList);
      setEngines(nextEngines);
      setLoadError(null);
    } catch (err) {
      setLoadError(toIpcError(err));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const replace = useCallback((updated: ConnectionSummary) => {
    setList((l) => l && { ...l, connections: l.connections.map((c) => (c.id === updated.id ? updated : c)) });
  }, []);

  const create = useCallback(async (input: ConnectionInput) => {
    const created = await api.connections.create(input);
    setList((l) => l && { ...l, connections: [...l.connections, created] });
    return created;
  }, []);

  /** Changing how a connection connects closes its session in main; mirror that here. */
  const update = useCallback(
    async (id: string, patch: ConnectionPatch) => {
      const updated = await api.connections.update(id, patch);
      replace(updated);
      const cosmetic = Object.keys(patch).every((k) => k === "name" || k === "color");
      if (!cosmetic) setStatus(id, CLOSED);
      return updated;
    },
    [replace, setStatus],
  );

  const duplicate = useCallback(async (id: string) => {
    const copy = await api.connections.duplicate(id);
    setList((l) => {
      if (!l) return l;
      const at = l.connections.findIndex((c) => c.id === id);
      const connections = [...l.connections];
      connections.splice(at + 1, 0, copy);
      return { ...l, connections };
    });
    return copy;
  }, []);

  const remove = useCallback(async (id: string) => {
    await api.connections.delete(id);
    setList((l) => l && { ...l, connections: l.connections.filter((c) => c.id !== id) });
    setStatuses(({ [id]: _, ...rest }) => rest);
  }, []);

  /** Opens a session. Failures are recorded in the status and rethrown. */
  const open = useCallback(
    async (id: string, password?: string, sshPassword?: string) => {
      setStatus(id, { state: "connecting" });
      try {
        const session = await api.db.open(id, password, sshPassword);
        setStatus(id, { state: "connected", session });
        return session;
      } catch (err) {
        setStatus(id, { state: "failed", error: toIpcError(err) });
        throw err;
      }
    },
    [setStatus],
  );

  const close = useCallback(
    async (id: string) => {
      await api.db.close(id);
      setStatus(id, CLOSED);
    },
    [setStatus],
  );

  const engineById = useMemo(() => new Map(engines.map((e) => [e.engine, e])), [engines]);

  return {
    list,
    engines,
    engineById,
    loadError,
    statusOf: (id: string): ConnectionStatus => statuses[id] ?? CLOSED,
    reload,
    create,
    update,
    duplicate,
    remove,
    open,
    close,
    setStatus,
  };
}

export type Connections = ReturnType<typeof useConnections>;
