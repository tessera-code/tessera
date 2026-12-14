import { Redis } from "ioredis";
import {
  analyzeRedis,
  CancelledError,
  keyDataProblem,
  parseRedisCommand,
  parseRedisCommandBytes,
  ReadOnlyConnectionError,
  refusedRedisCommand,
  splitRedisCommands,
  TesseraError,
  throwIfCancelled,
  isLoopbackHost,
  localWhen,
  type AdapterCapabilities,
  type AdapterFactory,
  type ChangeSet,
  type ChangeSetResult,
  type ConnectionConfig,
  type ConnectOptions,
  type DatabaseAdapter,
  type DataRecord,
  type FieldInfo,
  type Filter,
  type KeyData,
  type KeyEntry,
  type KeyInput,
  type Namespace,
  type ObjectInfo,
  type ObjectRef,
  type OperationOptions,
  type Page,
  type ReadOptions,
  type RecordKey,
  type ResultSet,
  type StatementAnalysis,
  type StatementResult,
  type WriteResult,
} from "@tessera/core";
import { mapRedisError, type ErrorContext } from "./errors.js";
import { clientOptions, connectionFields, describeServer, parseSettings, type RedisSettings } from "./options.js";
import { toResults } from "./replies.js";
import { readKey, readRecords, type Reader } from "./read.js";
import {
  commandText,
  createCommands,
  diffCommands,
  insertCommands,
  ttlCommand,
  ttlValue,
  updateCommands,
  type Command,
} from "./writes.js";
import {
  compareValues,
  containsGlob,
  databaseOf,
  escapeGlob,
  fieldToColumn,
  groupOf,
  keyName,
  META,
  passes,
  rowKey,
  type Group,
} from "./values.js";

/** Largest page `read` returns, whatever the caller asks for. */
export const MAX_PAGE_SIZE = 1000;
/** Keys asked for per SCAN call (a hint to the server). */
const SCAN_COUNT = 1000;
/** Keys `describe` reads to infer a group's fields. */
const SAMPLE_SIZE = 200;
/** Keys sampled to find a database's key groups. */
const GROUP_SAMPLE = 10_000;
/** Most keys `read` sorts by name, and most it sorts or filters by value. */
export const SORT_LIMIT = 100_000;
export const VALUE_SORT_LIMIT = 10_000;
/** How long a sorted listing is kept for its next pages, and how many are kept. */
const SNAPSHOT_TTL_MS = 5 * 60_000;
const SNAPSHOTS_KEPT = 8;
/** How long an inferred shape is reused by `read` before sampling again. */
const SHAPE_TTL_MS = 30_000;
/** How long a cancelled query may take to stop before its connection is closed. */
const CANCEL_GRACE_MS = 1500;
/** Tries at a WATCH-guarded write when other clients keep changing the keys. */
const WRITE_ATTEMPTS = 3;

/**
 * Transactions: changes are applied with MULTI/EXEC under WATCH, after
 * checking that every key to change exists (and every key to add doesn't),
 * so a change set applies whole or not at all.
 */
const capabilities: AdapterCapabilities = {
  model: "key-value",
  queryLanguage: "redis",
  transactions: true,
  schemas: false,
  keyEditing: true,
};

interface Shape {
  fields: FieldInfo[];
  at: number;
}

/** A listing sorted in full, kept so its next pages are slices of it. */
interface Snapshot {
  /** Key names in order, when only names were needed to sort and filter. */
  names?: string[];
  /** Whole rows in order, when sorting or filtering needed values. */
  records?: DataRecord[];
  at: number;
}

interface QuerySession {
  client: Redis;
  /** CLIENT ID, to unblock a blocking command; undefined when the server won't say. */
  id?: string;
}

interface State {
  settings: RedisSettings;
  secret: string | undefined;
  /** One connection per numbered database in use (WATCH and SELECT are per connection). */
  clients: Map<number, Promise<Redis>>;
  /** The query editor's own connection, so blocking commands and MULTI don't touch browsing. */
  query: Promise<QuerySession> | undefined;
  shapes: Map<string, Shape>;
  snapshots: Map<string, Snapshot>;
  /** Writes run one at a time: WATCH belongs to the connection, not the caller. */
  writes: Promise<unknown>;
}

/**
 * Redis (and compatible servers: Valkey, KeyDB, Dragonfly, …). Object paths
 * are `[database, group]`: "db0" and a key group such as "user:*", whose rows
 * are its keys (see values.ts). Keys are listed with SCAN, never KEYS. The
 * query editor runs redis-cli style commands, one per line.
 *
 * Connection options: `url` (redis:// or rediss://, used instead of the
 * rest), `host` ("localhost"), `port` (6379), `database` (0), `user`, `sslMode`.
 * Redis Cluster and Sentinel aren't supported.
 */
export class RedisAdapter implements DatabaseAdapter {
  readonly engine = "redis" as const;
  readonly capabilities = capabilities;
  private state: State | undefined;

  async connect(config: ConnectionConfig, secret?: string, options?: ConnectOptions): Promise<void> {
    const settings = { ...parseSettings(config), ...(options?.via ? { via: options.via } : {}) };
    const state: State = {
      settings,
      secret,
      clients: new Map(),
      query: undefined,
      shapes: new Map(),
      snapshots: new Map(),
      writes: Promise.resolve(),
    };
    try {
      await this.client(state, settings.database);
    } catch (err) {
      await closeAll(state);
      throw mapRedisError(err, context(settings, "connect"));
    }
    this.state = state;
  }

  async disconnect(): Promise<void> {
    const state = this.state;
    this.state = undefined;
    if (state) await closeAll(state);
  }

  async ping(): Promise<void> {
    const state = this.connected();
    await this.run(state, "browse", async () => {
      await (await this.client(state, state.settings.database)).ping();
    });
  }

  async listNamespaces(parent?: ObjectRef): Promise<Namespace[]> {
    const state = this.connected();
    if (!parent) {
      return this.run(state, "browse", async () => {
        const client = await this.client(state, state.settings.database);
        const dbs = new Set([0, state.settings.database]);
        try {
          const info = await client.info("keyspace");
          for (const m of info.matchAll(/^db(\d+):keys=(\d+)/gm)) if (Number(m[2]) > 0) dbs.add(Number(m[1]));
        } catch {
          // INFO may be denied by an access list; the connection's own database still shows.
        }
        return [...dbs].sort((a, b) => a - b).map((db) => ({ path: [`db${db}`], kind: "database" as const, hasChildren: true }));
      });
    }
    const db = databaseOf(parent.path[0]);
    if (parent.kind !== "database" || db === undefined || parent.path.length !== 1) return [];
    return this.run(state, "browse", async () => {
      const client = await this.client(state, db);
      // Groups are the keys' first ":" segment, from a sample: KEYS would stop the server on a large database.
      const groups = new Set<string>();
      const { names } = await scan(client, "*", GROUP_SAMPLE);
      for (const name of names) {
        const at = name.indexOf(":");
        if (at > 0) groups.add(name.slice(0, at + 1));
      }
      return [
        { path: [`db${db}`, "*"], kind: "keyPattern" as const, hasChildren: false },
        ...[...groups].sort().map((g) => ({ path: [`db${db}`, `${g}*`], kind: "keyPattern" as const, hasChildren: false })),
      ];
    });
  }

  async describe(target: ObjectRef): Promise<ObjectInfo> {
    const state = this.connected();
    return this.run(state, "browse", async () => {
      const group = groupOf(target);
      const client = await this.client(state, group.db);
      const { names, complete } = await scan(client, escapeGlob(group.prefix) + "*", SAMPLE_SIZE);
      if (names.length === 0 && group.prefix !== "") throw new TesseraError("not-found", `No keys start with "${group.prefix}" in db${group.db}.`);
      const records = (await readRecords(reader(client), names, group.prefix)).filter((r): r is DataRecord => r !== undefined);
      const fields = shapeOf(records);
      state.shapes.set(shapeKey(target), { fields, at: Date.now() });
      const info: ObjectInfo = { ref: target, fields, keyFields: ["key"] };
      if (group.prefix === "") info.approximateCount = Number(await client.dbsize());
      else if (complete) info.approximateCount = names.length;
      return info;
    });
  }

  async read(target: ObjectRef, options: ReadOptions, operation?: OperationOptions): Promise<Page> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    return this.run(state, "read", async () => {
      const group = groupOf(target);
      const client = await this.client(state, group.db);
      const filters = options.filters ?? [];
      const sort = options.sort ?? [];
      await this.assertFields(state, target, [...filters, ...sort].map((x) => x.field));
      const limit = Math.min(Math.max(1, Math.floor(options.limit)), MAX_PAGE_SIZE);
      const keyFilters = filters.filter((f) => f.field === "key");
      const valueFilters = filters.filter((f) => f.field !== "key");

      // A key given exactly: no scan at all.
      const exact = keyFilters.find((f) => f.op === "eq");
      if (exact) {
        if (options.cursor) return { records: [], fields: [] };
        const name = keyName(exact.value, group.prefix);
        const [record] = await readRecords(reader(client), [name], group.prefix);
        const records = record && passes(record, filters) ? [record] : [];
        return { records, fields: pageFields(state, target, records) };
      }

      const contains = keyFilters.find((f) => f.op === "contains" && String(f.value ?? "") !== "");
      const match = escapeGlob(group.prefix) + (contains ? containsGlob(String(contains.value)) : "*");
      const keepName = (name: string) => passes({ key: rowKey(name, group.prefix) }, keyFilters);

      if (sort.length === 0) return this.streamPage(state, target, client, group, match, keepName, valueFilters, limit, options.cursor, signal);

      // Sorted: every matching key first (kept for the next pages), then a slice.
      const [snapshotId, offsetText] = (options.cursor ?? "").split(":");
      let snapshot = options.cursor ? state.snapshots.get(snapshotId!) : undefined;
      const offset = options.cursor ? Number(offsetText) || 0 : 0;
      const id = snapshot ? snapshotId! : crypto.randomUUID();
      if (!snapshot) {
        const { names, complete } = await scan(client, match, SORT_LIMIT, signal);
        if (!complete) {
          throw new TesseraError("invalid-input", `Sorting needs every key in the group, and more than ${SORT_LIMIT.toLocaleString("en-US")} match. Filter by key first.`);
        }
        const kept = [...new Set(names)].filter(keepName);
        const byValue = valueFilters.length > 0 || sort.some((s) => s.field !== "key");
        if (byValue) {
          if (kept.length > VALUE_SORT_LIMIT) {
            throw new TesseraError(
              "invalid-input",
              `Sorting or filtering by a value reads every key, and ${kept.length.toLocaleString("en-US")} match (the most is ${VALUE_SORT_LIMIT.toLocaleString("en-US")}). Filter by key first.`,
            );
          }
          const records = (await readRecords(reader(client), kept, group.prefix, signal)).filter((r): r is DataRecord => r !== undefined && passes(r, valueFilters));
          snapshot = { records: records.sort(byColumns(sort)), at: Date.now() };
        } else {
          const order = byColumns(sort);
          snapshot = { names: kept.sort((a, b) => order({ key: rowKey(a, group.prefix) }, { key: rowKey(b, group.prefix) })), at: Date.now() };
        }
        keepSnapshot(state, id, snapshot);
      }
      const total = snapshot.records?.length ?? snapshot.names!.length;
      const records = snapshot.records
        ? snapshot.records.slice(offset, offset + limit)
        : (await readRecords(reader(client), snapshot.names!.slice(offset, offset + limit), group.prefix, signal)).filter((r): r is DataRecord => r !== undefined);
      const page: Page = { records, fields: pageFields(state, target, records) };
      if (offset + limit < total) page.nextCursor = `${id}:${offset + limit}`;
      return page;
    });
  }

  /**
   * An unsorted page straight from SCAN. The cursor is the SCAN cursor of the
   * batch the page stopped in, and how many of that batch's keys it used.
   */
  private async streamPage(
    state: State,
    target: ObjectRef,
    client: Redis,
    group: Group,
    match: string,
    keepName: (name: string) => boolean,
    valueFilters: Filter[],
    limit: number,
    cursor: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Page> {
    const [startCursor = "0", skipText = "0"] = (cursor ?? "0:0").split(":");
    let scanCursor = startCursor;
    let skip = Number(skipText) || 0;
    const records: DataRecord[] = [];
    for (;;) {
      throwIfCancelled(signal);
      const [next, batch] = await client.scan(scanCursor, "MATCH", match, "COUNT", SCAN_COUNT);
      const names = [...new Set(batch)];
      let i = skip;
      while (i < names.length && records.length < limit) {
        const take = names.slice(i, i + limit - records.length);
        i += take.length;
        const loaded = await readRecords(reader(client), take.filter(keepName), group.prefix, signal);
        records.push(...loaded.filter((r): r is DataRecord => r !== undefined && passes(r, valueFilters)));
      }
      const page: Page = { records, fields: [] };
      if (records.length >= limit) {
        if (i < names.length) page.nextCursor = `${scanCursor}:${i}`;
        else if (next !== "0") page.nextCursor = `${next}:0`;
      }
      if (records.length >= limit || next === "0") return { ...page, fields: pageFields(state, target, records) };
      scanCursor = next;
      skip = 0;
    }
  }

  async insert(target: ObjectRef, records: DataRecord[]): Promise<WriteResult> {
    const result = await this.applyChanges(target, { inserts: records });
    return { affected: result.inserted };
  }

  async update(target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult> {
    try {
      const result = await this.applyChanges(target, { updates: [{ key, changes }] });
      return { affected: result.updated };
    } catch (err) {
      if (err instanceof MissingKeyError) return { affected: 0 };
      throw err;
    }
  }

  async delete(target: ObjectRef, keys: RecordKey[]): Promise<WriteResult> {
    const state = this.writable();
    return this.run(state, "write", async () => {
      const group = groupOf(target);
      if (keys.length === 0) return { affected: 0 };
      const client = await this.client(state, group.db);
      const names = keys.map((k) => keyName(k["key"], group.prefix));
      return { affected: Number(await client.unlink(...names)) };
    });
  }

  async applyChanges(target: ObjectRef, changes: ChangeSet): Promise<ChangeSetResult> {
    const state = this.writable();
    return this.run(state, "write", async () => {
      const group = groupOf(target);
      const client = await this.client(state, group.db);
      const plan = planChanges(group, changes);
      return this.transaction(state, client, plan.watch, async () => ({ commands: await plan.commands(client), result: plan.result }));
    });
  }

  async previewChanges(target: ObjectRef, changes: ChangeSet): Promise<string[]> {
    const state = this.connected();
    return this.run(state, "read", async () => {
      const group = groupOf(target);
      const client = await this.client(state, group.db);
      return (await planChanges(group, changes).commands(client, true)).map(commandText);
    });
  }

  // --- the key editor ---

  async getKey(target: ObjectRef, key: RecordKey): Promise<KeyEntry> {
    const state = this.connected();
    return this.run(state, "read", async () => {
      const group = groupOf(target);
      const client = await this.client(state, group.db);
      const entry = await readKey(reader(client), keyName(key["key"], group.prefix));
      if (!entry) throw new TesseraError("not-found", "This key no longer exists. It may have expired or been deleted.");
      return entry;
    });
  }

  async putKey(target: ObjectRef, key: RecordKey | undefined, entry: KeyInput): Promise<RecordKey | undefined> {
    const state = this.writable();
    return this.run(state, "write", async () => {
      const group = groupOf(target);
      const client = await this.client(state, group.db);
      const name = entry.name;
      if (!name) throw new TesseraError("invalid-input", "A key needs a name.");
      const problem = keyDataProblem(entry.data, key === undefined) ?? streamIdProblem(entry.data, key === undefined);
      if (problem) throw new TesseraError("invalid-input", problem);
      const ttl = entry.ttl === undefined ? undefined : ttlValue(entry.ttl);
      const original = key === undefined ? undefined : keyName(key["key"], group.prefix);
      const watch = original === undefined || original === name ? [name] : [original, name];

      await this.transaction(state, client, watch, async () => {
        if (original === undefined) {
          if (Number(await client.exists(name)) > 0) throw new TesseraError("constraint-violation", `A key named "${name}" already exists.`);
          const commands = createCommands(name, entry.data);
          if (ttl != null) commands.push(ttlCommand(name, ttl));
          return { commands, result: undefined };
        }
        const current = await readKey(reader(client), original);
        if (!current) throw new TesseraError("not-found", "This key no longer exists. It may have expired or been deleted.");
        if (current.readOnly) throw new TesseraError("invalid-input", current.readOnly);
        const commands: Command[] = [];
        if (name !== original) {
          if (Number(await client.exists(name)) > 0) throw new TesseraError("constraint-violation", `A key named "${name}" already exists.`);
          commands.push(["RENAME", original, name]);
        }
        if (current.data && current.data.type === entry.data.type) {
          commands.push(...diffCommands(name, current.data, entry.data));
          // A rewritten list loses its expiry with DEL; put it back.
          if (ttl === undefined && current.ttl !== null && commands.some((c) => c[0] === "DEL")) commands.push(["PEXPIRE", name, String(await client.pttl(original))]);
        } else {
          const pttl = ttl === undefined && current.ttl !== null ? Number(await client.pttl(original)) : -1;
          commands.push(["DEL", name], ...createCommands(name, entry.data));
          if (pttl > 0) commands.push(["PEXPIRE", name, String(pttl)]);
        }
        if (ttl !== undefined && ttl !== current.ttl) commands.push(ttlCommand(name, ttl));
        return { commands, result: undefined };
      });
      return name.startsWith(group.prefix) ? { key: rowKey(name, group.prefix) } : undefined;
    });
  }

  // --- the query editor ---

  analyzeQuery(text: string): StatementAnalysis[] {
    return analyzeRedis(text);
  }

  async runQuery(text: string, operation?: OperationOptions): Promise<ResultSet> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const started = performance.now();
    const commands = splitRedisCommands(text).map((s) => {
      try {
        return { args: parseRedisCommand(s.text), bytes: parseRedisCommandBytes(s.text).map((b) => Buffer.from(b)) };
      } catch (err) {
        throw new TesseraError("query-failed", `${(err as Error).message} (${s.text})`);
      }
    });
    for (const { args } of commands) {
      const refused = refusedRedisCommand(args);
      if (refused) throw new TesseraError("unsupported", refused);
    }
    if (state.settings.readOnly) {
      const write = analyzeRedis(text).find((s) => s.kind === "write");
      if (write) throw new ReadOnlyConnectionError(state.settings.name);
    }
    const results: StatementResult[] = [];
    for (const { args, bytes } of commands.filter((c) => c.args.length > 0)) {
      const reply = await this.runCommand(state, bytes, signal);
      results.push(...toResults(args, reply));
    }
    return { results, durationMs: Math.round(performance.now() - started) };
  }

  /**
   * One command on the query connection. Cancelling unblocks a blocking
   * command (BLPOP, XREAD BLOCK, …); anything still running after a grace
   * period loses its connection, and the next command opens a new one.
   */
  private async runCommand(state: State, args: Buffer[], signal: AbortSignal | undefined): Promise<unknown> {
    const session = await this.querySession(state);
    throwIfCancelled(signal);
    const [name, ...rest] = args as [Buffer, ...Buffer[]];
    const running = session.client.callBuffer(name.toString(), rest);
    if (!signal) return this.run(state, "query", () => running);
    return this.run(
      state,
      "query",
      () =>
        new Promise<unknown>((resolve, reject) => {
          let timer: NodeJS.Timeout | undefined;
          const onAbort = () => {
            if (session.id !== undefined) {
              void this.client(state, state.settings.database)
                .then((c) => c.client("UNBLOCK", session.id!, "ERROR"))
                .catch(() => undefined);
            }
            timer = setTimeout(() => {
              if (state.query && this.state === state) state.query = undefined;
              session.client.disconnect();
              reject(new CancelledError());
            }, CANCEL_GRACE_MS);
          };
          signal.addEventListener("abort", onAbort, { once: true });
          running.then(
            (value) => {
              clearTimeout(timer);
              signal.removeEventListener("abort", onAbort);
              if (signal.aborted) reject(new CancelledError());
              else resolve(value);
            },
            (err: unknown) => {
              clearTimeout(timer);
              signal.removeEventListener("abort", onAbort);
              reject(signal.aborted ? new CancelledError() : err);
            },
          );
        }),
    );
  }

  private querySession(state: State): Promise<QuerySession> {
    state.query ??= (async () => {
      const client = await openClient(state, state.settings.database);
      let id: string | undefined;
      try {
        id = String(await client.client("ID"));
      } catch {
        // Without CLIENT ID, cancelling closes the connection instead.
      }
      client.on("end", () => {
        if (state.query === session) state.query = undefined;
      });
      return id === undefined ? { client } : { client, id };
    })();
    const session = state.query;
    session.catch(() => {
      if (state.query === session) state.query = undefined;
    });
    return session;
  }

  // --- helpers ---

  /** The connection for database `db`, opened on first use (and again after it drops). */
  private client(state: State, db: number): Promise<Redis> {
    let pending = state.clients.get(db);
    if (!pending) {
      pending = openClient(state, db);
      state.clients.set(db, pending);
      const opened = pending;
      opened.then(
        (client) => client.on("end", () => state.clients.get(db) === opened && state.clients.delete(db)),
        () => state.clients.get(db) === opened && state.clients.delete(db),
      );
    }
    return pending;
  }

  /** Runs `body` with `watch` watched; retries when another client changed them before EXEC. */
  private async transaction<T>(state: State, client: Redis, watch: string[], body: () => Promise<{ commands: Command[]; result: T }>): Promise<T> {
    const run = async (): Promise<T> => {
      for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
        if (watch.length) await client.watch(...watch);
        let planned: { commands: Command[]; result: T };
        try {
          planned = await body();
        } catch (err) {
          await client.unwatch().catch(() => undefined);
          throw err;
        }
        if (planned.commands.length === 0) {
          await client.unwatch();
          return planned.result;
        }
        const multi = client.multi();
        for (const [name, ...args] of planned.commands) multi.call(name, ...args);
        const replies = await multi.exec();
        if (replies === null) continue;
        const failed = replies.find(([err]) => err);
        if (failed) throw failed[0];
        return planned.result;
      }
      throw new TesseraError("query-failed", "Other clients kept changing these keys while saving. Try again.");
    };
    const next = state.writes.then(run, run);
    state.writes = next.catch(() => undefined);
    return next;
  }

  /** Throws `invalid-input` unless every field is known for `target`, sampling it again once if needed. */
  private async assertFields(state: State, target: ObjectRef, fields: string[]): Promise<void> {
    const known = () => new Set(state.shapes.get(shapeKey(target))?.fields.map((f) => f.name) ?? []);
    const unknown = () => fields.filter((f) => !known().has(f) && !(META as readonly string[]).includes(f));
    const cached = state.shapes.get(shapeKey(target));
    if (!cached || Date.now() - cached.at > SHAPE_TTL_MS || unknown().length > 0) await this.describe(target).catch(() => undefined);
    const missing = unknown();
    if (missing.length > 0) throw new TesseraError("invalid-input", `No key here has a field "${missing[0]}".`);
  }

  private connected(): State {
    if (!this.state) throw new TesseraError("not-connected", "Not connected. Connect first.");
    return this.state;
  }

  private writable(): State {
    const state = this.connected();
    if (state.settings.readOnly) throw new ReadOnlyConnectionError(state.settings.name);
    return state;
  }

  private async run<T>(state: State, operation: ErrorContext["operation"], body: () => Promise<T>): Promise<T> {
    try {
      return await body();
    } catch (err) {
      throw mapRedisError(err, context(state.settings, operation));
    }
  }
}

/** A key to change is gone: `not-found` for change sets, `affected: 0` for `update`. */
class MissingKeyError extends TesseraError {
  constructor(name: string) {
    super("not-found", `The key "${name}" no longer exists. Reload and try again.`);
  }
}

interface Plan {
  watch: string[];
  result: ChangeSetResult;
  /** The commands, after checking the keys (`preview` skips nothing but runs nothing either). */
  commands(client: Redis, preview?: boolean): Promise<Command[]>;
}

/**
 * Deletes, then updates, then inserts. Every key to delete or update must
 * exist and every key to insert must not (unless deleted first), so a
 * failure leaves everything as it was.
 */
function planChanges(group: Group, changes: ChangeSet): Plan {
  const deletes = (changes.deletes ?? []).map((k) => keyName(k["key"], group.prefix));
  const updates = (changes.updates ?? []).map((u) => ({
    name: keyName(u.key["key"], group.prefix),
    rename: u.changes["key"] === undefined ? undefined : keyName(u.changes["key"], group.prefix),
    changes: u.changes,
  }));
  const inserts = (changes.inserts ?? []).map((r) => ({ name: keyName(r["key"], group.prefix), record: r }));
  const watch = [...new Set([...deletes, ...updates.flatMap((u) => (u.rename ? [u.name, u.rename] : [u.name])), ...inserts.map((i) => i.name)])];
  return {
    watch,
    result: { deleted: deletes.length, updated: updates.length, inserted: inserts.length },
    async commands(client, preview = false) {
      const commands: Command[] = [];
      const names = [...new Set([...deletes, ...updates.map((u) => u.name)])];
      const types = new Map<string, string>();
      if (names.length) {
        const pipeline = client.pipeline();
        for (const n of names) pipeline.type(n);
        const replies = (await pipeline.exec()) ?? [];
        names.forEach((n, i) => types.set(n, String(replies[i]?.[1] ?? "none")));
      }
      const gone = new Set<string>();
      for (const name of deletes) {
        if (types.get(name) === "none" && !preview) throw new MissingKeyError(name);
        gone.add(name);
      }
      if (deletes.length) commands.push(["UNLINK", ...deletes]);
      for (const u of updates) {
        const type = types.get(u.name) ?? "none";
        if ((type === "none" || gone.has(u.name)) && !preview) throw new MissingKeyError(u.name);
        if (u.rename !== undefined && u.rename !== u.name && !preview && Number(await client.exists(u.rename)) > 0 && !gone.has(u.rename)) {
          throw new TesseraError("constraint-violation", `A key named "${u.rename}" already exists.`);
        }
        commands.push(...updateCommands(u.name, type, u.changes, u.rename));
      }
      for (const ins of inserts) {
        if (!preview && !gone.has(ins.name) && Number(await client.exists(ins.name)) > 0) {
          throw new TesseraError("constraint-violation", `A key named "${ins.name}" already exists.`);
        }
        commands.push(...insertCommands(ins.name, ins.record));
      }
      return commands;
    },
  };
}

/** New stream entries with explicit IDs must come in increasing order (existing entries keep theirs). */
function streamIdProblem(data: KeyData, isNew: boolean): string | undefined {
  if (data.type !== "stream" || !isNew) return undefined;
  let last: [bigint, bigint] = [0n, 0n];
  for (const e of data.value) {
    if (e.id === "*" || e.id.endsWith("-*")) continue;
    const [ms, seq = "0"] = e.id.split("-");
    const id: [bigint, bigint] = [BigInt(ms!), BigInt(seq)];
    if (id[0] < last[0] || (id[0] === last[0] && id[1] <= last[1])) return `Entry IDs must increase: ${e.id} comes too late. Use "*" to let the server pick.`;
    last = id;
  }
  return undefined;
}

/** Fields of a group from sample rows: the fixed columns, then hash fields by how many keys have them. */
function shapeOf(records: DataRecord[]): FieldInfo[] {
  const hashes = records.filter((r) => r["type"] === "hash");
  const counts = new Map<string, number>();
  for (const r of hashes) for (const k of Object.keys(r)) if (!(META as readonly string[]).includes(k)) counts.set(k, (counts.get(k) ?? 0) + 1);
  const fields: FieldInfo[] = [
    { name: "key", type: "key", nullable: false, isPrimaryKey: true },
    { name: "type", type: "type", nullable: false, isPrimaryKey: false },
    { name: "ttl", type: "seconds", nullable: true, isPrimaryKey: false },
  ];
  if (records.length === 0 || records.some((r) => r["type"] !== "hash")) fields.push({ name: "value", type: "value", nullable: true, isPrimaryKey: false });
  for (const [name, n] of counts) fields.push({ name, type: "hash field", nullable: n < hashes.length, isPrimaryKey: false });
  return fields;
}

/**
 * The group's known fields, plus any hash fields these rows have that the
 * sample didn't. Rows get null for the fields they lack, as a missing hash
 * field reads like an empty column.
 */
function pageFields(state: State, target: ObjectRef, records: DataRecord[]): FieldInfo[] {
  const fields = [...(state.shapes.get(shapeKey(target))?.fields ?? shapeOf(records))];
  const names = new Set(fields.map((f) => f.name));
  for (const r of records) {
    for (const k of Object.keys(r)) {
      if (names.has(k)) continue;
      names.add(k);
      fields.push({ name: k, type: k === "value" ? "value" : "hash field", nullable: true, isPrimaryKey: false });
    }
  }
  for (const r of records) for (const f of fields) if (!(f.name in r)) r[f.name] = null;
  return fields;
}

const byColumns =
  (sort: NonNullable<ReadOptions["sort"]>) =>
  (a: DataRecord, b: DataRecord): number => {
    for (const s of sort) {
      const c = compareValues(a[s.field], b[s.field]);
      if (c !== 0) return s.direction === "desc" ? -c : c;
    }
    return compareValues(a["key"], b["key"]);
  };

function keepSnapshot(state: State, id: string, snapshot: Snapshot): void {
  const now = Date.now();
  for (const [k, s] of state.snapshots) if (now - s.at > SNAPSHOT_TTL_MS) state.snapshots.delete(k);
  state.snapshots.set(id, snapshot);
  while (state.snapshots.size > SNAPSHOTS_KEPT) state.snapshots.delete(state.snapshots.keys().next().value!);
}

/** Key names matching `match`, up to `max` (`complete` says whether that was all of them). */
async function scan(client: Redis, match: string, max: number, signal?: AbortSignal): Promise<{ names: string[]; complete: boolean }> {
  const names: string[] = [];
  let cursor = "0";
  do {
    throwIfCancelled(signal);
    const [next, batch] = await client.scan(cursor, "MATCH", match, "COUNT", SCAN_COUNT);
    names.push(...batch);
    cursor = next;
    if (names.length >= max && cursor !== "0") return { names: [...new Set(names)].slice(0, max), complete: false };
  } while (cursor !== "0");
  return { names: [...new Set(names)], complete: true };
}

const reader = (client: Redis): Reader => ({
  async batch(commands) {
    if (commands.length === 0) return [];
    const pipeline = client.pipeline();
    for (const [name, ...args] of commands) pipeline.callBuffer(name, args);
    const replies = (await pipeline.exec()) ?? [];
    return replies.map(([err, value]) => {
      if (err) throw err;
      return value;
    });
  },
});

const shapeKey = (target: ObjectRef) => JSON.stringify(target.path);

async function openClient(state: State, db: number): Promise<Redis> {
  const client = new Redis(clientOptions(state.settings, state.secret, db));
  let lastError: unknown;
  // ioredis reports connection errors as events too; they are handled through the calls that fail.
  client.on("error", (err: unknown) => (lastError = err));
  try {
    await client.connect();
    // Signing in happens as part of connecting, but its reply may come after; PING waits for it.
    await client.ping();
  } catch (err) {
    client.disconnect();
    const closed = err instanceof Error && /^Connection is closed/.test(err.message);
    throw closed && lastError ? lastError : err;
  }
  return client;
}

async function closeAll(state: State): Promise<void> {
  const clients = [...state.clients.values(), ...(state.query ? [state.query.then((q) => q.client)] : [])];
  state.clients.clear();
  state.query = undefined;
  await Promise.all(
    clients.map(async (pending) => {
      const client = await pending.catch(() => undefined);
      if (!client) return;
      await Promise.race([client.quit().catch(() => undefined), new Promise((r) => setTimeout(r, 1000))]);
      client.disconnect();
    }),
  );
}

function context(settings: RedisSettings, operation: ErrorContext["operation"]): ErrorContext {
  return { operation, server: describeServer(settings), user: settings.user };
}

const factory: AdapterFactory = {
  engine: "redis",
  displayName: "Redis",
  capabilities,
  connectionFields,
  usesPassword: true,
  tunnelTarget: (config) => {
    const { host, port } = parseSettings(config);
    return { host, port };
  },
  isLocal: (config) => localWhen(() => isLoopbackHost(parseSettings(config).host)),
  create: () => new RedisAdapter(),
};

export default factory;
export { fieldToColumn };
