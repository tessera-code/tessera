import {
  CancelledError,
  ReadOnlyConnectionError,
  TesseraError,
  type ChangeSet,
  type ConnectionConfig,
  type DatabaseAdapter,
  type DataRecord,
  type KeyEntry,
  type KeyInput,
  type Namespace,
  type ObjectInfo,
  type ObjectRef,
  type Page,
  type ReadOptions,
  type RecordKey,
  type ResultSet,
  type WriteResult,
} from "@tessera/core";
import type { ApplyChangesResult, ChangeFailure, ConnectionTestResult, SessionInfo } from "../../shared/ipc";
import type { AdapterRegistry } from "../adapters/registry";
import { normalizeError, toIpcError } from "../errors";

/** Where the session manager gets saved connections (the ConnectionService in the app). */
export interface ConnectionLookup {
  getConnectionWithSecret(id: string): Promise<{ config: ConnectionConfig; secret?: string }>;
}

export interface SessionManagerOptions {
  registry: AdapterRegistry;
  connections: ConnectionLookup;
  /** How long connecting may take before it fails with `timeout`. */
  connectTimeoutMs?: number;
}

interface Session {
  config: ConnectionConfig;
  adapter: DatabaseAdapter;
  /** Running cancellable calls, by request id. */
  requests: Map<string, AbortController>;
}

/**
 * Open database connections, one per saved connection. Every database call
 * from the UI goes through here: it finds the session, enforces read-only
 * mode, makes calls cancellable and turns driver errors into TesseraErrors.
 */
export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly opening = new Map<string, Promise<Session>>();
  /** Request id -> session, for `cancel`. */
  private readonly requestOwners = new Map<string, Session>();
  private readonly connectTimeoutMs: number;

  constructor(private readonly options: SessionManagerOptions) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? 20_000;
  }

  /** `secret` replaces the saved password, for connections that don't save one. */
  async open(connectionId: string, secret?: string): Promise<SessionInfo> {
    const session = this.sessions.get(connectionId) ?? (await this.openOnce(connectionId, secret));
    return describeSession(session);
  }

  isOpen(connectionId: string): boolean {
    return this.sessions.has(connectionId);
  }

  async close(connectionId: string): Promise<void> {
    const session = this.sessions.get(connectionId);
    if (!session) return;
    this.sessions.delete(connectionId);
    for (const [requestId, controller] of session.requests) {
      controller.abort();
      this.requestOwners.delete(requestId);
    }
    await session.adapter.disconnect().catch(() => undefined);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }

  /** Connects with unsaved settings, pings and disconnects. */
  async test(config: ConnectionConfig, secret?: string): Promise<ConnectionTestResult> {
    const adapter = this.options.registry.get(config.engine).create();
    const started = performance.now();
    try {
      await this.connect(adapter, config, secret);
      await adapter.ping();
      return { durationMs: Math.round(performance.now() - started) };
    } catch (err) {
      throw normalizeError(err, config);
    } finally {
      await adapter.disconnect().catch(() => undefined);
    }
  }

  ping(connectionId: string): Promise<void> {
    return this.call(connectionId, (a) => a.ping());
  }

  listNamespaces(connectionId: string, parent?: ObjectRef): Promise<Namespace[]> {
    return this.call(connectionId, (a) => a.listNamespaces(parent));
  }

  describe(connectionId: string, target: ObjectRef): Promise<ObjectInfo> {
    return this.call(connectionId, (a) => a.describe(target));
  }

  read(connectionId: string, target: ObjectRef, options: ReadOptions, requestId?: string): Promise<Page> {
    return this.call(connectionId, (a, signal) => a.read(target, options, { signal }), { requestId });
  }

  insert(connectionId: string, target: ObjectRef, records: DataRecord[]): Promise<WriteResult> {
    return this.call(connectionId, (a) => a.insert(target, records), { write: true });
  }

  update(connectionId: string, target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult> {
    return this.call(connectionId, (a) => a.update(target, key, changes), { write: true });
  }

  delete(connectionId: string, target: ObjectRef, keys: RecordKey[]): Promise<WriteResult> {
    return this.call(connectionId, (a) => a.delete(target, keys), { write: true });
  }

  // Whole documents, for the document editor (engines with capabilities.documentEditing).

  getDocument(connectionId: string, target: ObjectRef, key: RecordKey): Promise<DataRecord> {
    return this.call(connectionId, (a) => documentMethod(a, "getDocument").call(a, target, key));
  }

  replaceDocument(connectionId: string, target: ObjectRef, key: RecordKey, document: DataRecord): Promise<WriteResult> {
    return this.call(connectionId, (a) => documentMethod(a, "replaceDocument").call(a, target, key, document), { write: true });
  }

  insertDocument(connectionId: string, target: ObjectRef, document: DataRecord): Promise<RecordKey> {
    return this.call(connectionId, (a) => documentMethod(a, "insertDocument").call(a, target, document), { write: true });
  }

  // Whole keys, for the key editor (engines with capabilities.keyEditing).

  getKey(connectionId: string, target: ObjectRef, key: RecordKey): Promise<KeyEntry> {
    return this.call(connectionId, (a) => keyMethod(a, "getKey").call(a, target, key));
  }

  putKey(connectionId: string, target: ObjectRef, key: RecordKey | undefined, entry: KeyInput): Promise<RecordKey | undefined> {
    return this.call(connectionId, (a) => keyMethod(a, "putKey").call(a, target, key, entry), { write: true });
  }

  previewChanges(connectionId: string, target: ObjectRef, changes: ChangeSet): Promise<string[] | null> {
    return this.call(connectionId, async (a) => (a.previewChanges ? a.previewChanges(target, changes) : null));
  }

  /**
   * Applies staged edits: in one transaction when the adapter supports it,
   * otherwise change by change, collecting the ones that fail.
   */
  applyChanges(connectionId: string, target: ObjectRef, changes: ChangeSet): Promise<ApplyChangesResult> {
    return this.call(
      connectionId,
      async (a) => {
        if (a.applyChanges) return { ...(await a.applyChanges(target, changes)), transactional: true, failures: [] };
        const config = this.sessions.get(connectionId)!.config;
        const result: ApplyChangesResult = { deleted: 0, updated: 0, inserted: 0, transactional: false, failures: [] };
        const attempt = async (kind: ChangeFailure["kind"], index: number, run: () => Promise<number>) => {
          try {
            const affected = await run();
            if (affected === 0 && kind !== "insert") throw new TesseraError("not-found", "The row no longer exists. Reload and try again.");
            result[kind === "delete" ? "deleted" : kind === "update" ? "updated" : "inserted"] += affected;
          } catch (err) {
            result.failures.push({ kind, index, error: toIpcError(normalizeError(err, config)) });
          }
        };
        for (const [i, key] of (changes.deletes ?? []).entries()) await attempt("delete", i, async () => (await a.delete(target, [key])).affected);
        for (const [i, u] of (changes.updates ?? []).entries()) await attempt("update", i, async () => (await a.update(target, u.key, u.changes)).affected);
        for (const [i, r] of (changes.inserts ?? []).entries()) await attempt("insert", i, async () => (await a.insert(target, [r])).affected);
        return result;
      },
      { write: true },
    );
  }

  /**
   * Runs query text after checking it (see `checkQuery`). `confirmed` means
   * the user has confirmed its destructive statements.
   */
  runQuery(connectionId: string, text: string, requestId?: string, confirmed = false): Promise<ResultSet> {
    return this.call(
      connectionId,
      (a, signal) => {
        checkQuery(a, this.sessions.get(connectionId)!.config, text, confirmed);
        return a.runQuery(text, { signal });
      },
      { requestId },
    );
  }

  /** Stops a running call. Unknown or finished request ids are ignored. */
  cancel(requestId: string): void {
    this.requestOwners.get(requestId)?.requests.get(requestId)?.abort();
  }

  private openOnce(connectionId: string, secretOverride?: string): Promise<Session> {
    let pending = this.opening.get(connectionId);
    if (!pending) {
      pending = (async () => {
        const saved = await this.options.connections.getConnectionWithSecret(connectionId);
        const { config } = saved;
        const secret = secretOverride ?? saved.secret;
        const adapter = this.options.registry.get(config.engine).create();
        try {
          await this.connect(adapter, config, secret);
        } catch (err) {
          await adapter.disconnect().catch(() => undefined);
          throw normalizeError(err, config);
        }
        const session: Session = { config, adapter, requests: new Map() };
        this.sessions.set(connectionId, session);
        return session;
      })().finally(() => this.opening.delete(connectionId));
      this.opening.set(connectionId, pending);
    }
    return pending;
  }

  private async connect(adapter: DatabaseAdapter, config: ConnectionConfig, secret?: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new TesseraError("timeout", `Connecting took longer than ${Math.round(this.connectTimeoutMs / 1000)} seconds.`),
          ),
        this.connectTimeoutMs,
      );
    });
    try {
      await Promise.race([adapter.connect(config, secret), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async call<T>(
    connectionId: string,
    run: (adapter: DatabaseAdapter, signal: AbortSignal) => Promise<T>,
    { write = false, requestId }: { write?: boolean; requestId?: string | undefined } = {},
  ): Promise<T> {
    const session = this.sessions.get(connectionId);
    if (!session) throw new TesseraError("not-connected", "This connection isn't open. Connect to it first.");
    if (write && session.config.readOnly) throw new ReadOnlyConnectionError(session.config.name);
    if (requestId !== undefined && this.requestOwners.has(requestId)) {
      throw new TesseraError("invalid-input", "That request id is already in use.");
    }

    const controller = new AbortController();
    if (requestId !== undefined) {
      session.requests.set(requestId, controller);
      this.requestOwners.set(requestId, session);
    }
    try {
      return await abortable(run(session.adapter, controller.signal), controller.signal);
    } catch (err) {
      throw normalizeError(err, session.config);
    } finally {
      if (requestId !== undefined) {
        session.requests.delete(requestId);
        this.requestOwners.delete(requestId);
      }
    }
  }
}

const shorten = (sql: string): string => {
  const line = sql.replace(/\s+/g, " ").trim();
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
};

/**
 * The checks every query passes before it reaches the database:
 * - read-only connections refuse any statement that would change data (the
 *   adapter also opens read-only sessions where the engine has them, but this
 *   check doesn't depend on that);
 * - destructive statements need the user's confirmation.
 */
export function checkQuery(adapter: DatabaseAdapter, config: ConnectionConfig, text: string, confirmed: boolean): void {
  const statements = adapter.analyzeQuery?.(text);
  if (config.readOnly) {
    if (!statements) {
      throw new TesseraError("read-only", `"${config.name}" is read-only, and Tessera can't check ${adapter.engine} queries for changes, so queries are turned off for it.`);
    }
    const write = statements.find((s) => s.kind === "write");
    if (write) {
      throw new TesseraError(
        "read-only",
        `"${config.name}" is read-only, so this ${write.command} wasn't run. Turn off read-only mode in the connection's settings to make changes.`,
        { detail: shorten(write.text) },
      );
    }
  }
  const destructive = (statements ?? []).filter((s) => s.destructive);
  if (destructive.length > 0 && !confirmed) {
    throw new TesseraError(
      "confirmation-required",
      destructive.length === 1 ? "This statement can destroy data. Confirm to run it." : `${destructive.length} statements can destroy data. Confirm to run them.`,
      { detail: destructive.map((s) => `${s.destructive}\n  ${shorten(s.text)}`).join("\n") },
    );
  }
}

function describeSession({ config, adapter }: Session): SessionInfo {
  return { connectionId: config.id, engine: config.engine, capabilities: adapter.capabilities, readOnly: config.readOnly };
}

/**
 * Settles as soon as `signal` aborts, even if the adapter is slow to notice,
 * so the UI is never left waiting on a cancelled call.
 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CancelledError());
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** An adapter's document method, or `unsupported` for engines without document editing. */
function documentMethod<K extends "getDocument" | "replaceDocument" | "insertDocument">(adapter: DatabaseAdapter, name: K): NonNullable<DatabaseAdapter[K]> {
  const method = adapter[name];
  if (!method) throw new TesseraError("unsupported", "This database doesn't support editing whole documents.");
  return method as NonNullable<DatabaseAdapter[K]>;
}

/** An adapter's key method, or `unsupported` for engines without key editing. */
function keyMethod<K extends "getKey" | "putKey">(adapter: DatabaseAdapter, name: K): NonNullable<DatabaseAdapter[K]> {
  const method = adapter[name];
  if (!method) throw new TesseraError("unsupported", "This database doesn't support editing whole keys.");
  return method as NonNullable<DatabaseAdapter[K]>;
}
