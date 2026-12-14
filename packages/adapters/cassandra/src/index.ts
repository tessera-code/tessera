import cassandra from "cassandra-driver";
import {
  CancelledError,
  TesseraError,
  throwIfCancelled,
  isLoopbackHost,
  localWhen,
  type AdapterCapabilities,
  type AdapterFactory,
  type ConnectionConfig,
  type ConnectOptions,
  type DatabaseAdapter,
  type DataRecord,
  type Endpoint,
  type FieldInfo,
  type Filter,
  type IndexInfo,
  type Namespace,
  type ObjectInfo,
  type ObjectRef,
  type OperationOptions,
  type Page,
  type ReadOptions,
  type RecordBatch,
  type RecordKey,
  type ResultSet,
  type StatementAnalysis,
  type StatementResult,
  type StreamSource,
  type WriteResult,
} from "@tessera/core";
import { analyzeCql } from "./cql.js";
import { mapCassandraError, type ErrorContext } from "./errors.js";
import { connectionFields, describeServer, parseSettings, type CassandraSettings } from "./options.js";
import { compareRecords, passes, prepareValue, toRecord, typeName, type ColumnType } from "./values.js";

const { Client, auth, policies } = cassandra;
type Client = InstanceType<typeof Client>;

/** Largest page `read` returns, whatever the caller asks for. */
export const MAX_PAGE_SIZE = 1000;
/** Rows kept per statement in `runQuery`; the rest are left unread and the result is marked truncated. */
export const MAX_QUERY_ROWS = 10_000;
/**
 * Most rows `read` goes through to filter or sort in Tessera. Cassandra can
 * only do that itself within a partition, so a bigger table needs a filter
 * on its partition key (or the query editor).
 */
export const SCAN_LIMIT = 10_000;
/** Most rows `stream` holds to sort an export. Filtering alone streams any number. */
export const STREAM_SORT_LIMIT = 100_000;
/** Rows fetched per round trip when scanning or streaming. */
const FETCH_SIZE = 1000;
/** Rows `describe` reads to tell which regular columns hold nulls. */
const SAMPLE_SIZE = 200;
/** Writes sent at once by `insert` and `delete`. */
const WRITE_CONCURRENCY = 16;
/** How long table metadata is reused by `read` and writes before asking again. */
const TABLE_TTL_MS = 30_000;

/** Cassandra's own keyspaces (and DataStax Enterprise's), which the tree leaves out. */
const SYSTEM_KEYSPACES = new Set(["system", "system_auth", "system_schema", "system_distributed", "system_traces", "system_views", "system_virtual_schema"]);
const isSystemKeyspace = (name: string) => SYSTEM_KEYSPACES.has(name) || name.startsWith("dse_") || name === "solr_admin";

/**
 * No transactions: Cassandra has none across rows. Writes use lightweight
 * transactions (IF NOT EXISTS / IF EXISTS) so a duplicate key is refused
 * and missing keys count as unchanged, as on every other engine.
 */
const capabilities: AdapterCapabilities = {
  model: "wide-column",
  queryLanguage: "cql",
  transactions: false,
  schemas: false,
  streaming: true,
};

/** A table's columns, as `read` and the writes need them. */
interface Table {
  /** Every column, in Cassandra's order: partition key, clustering key, then the rest by name. */
  columns: { name: string; type: ColumnType }[];
  partitionKey: string[];
  clusteringKey: string[];
  isView: boolean;
  at: number;
}

interface State {
  client: Client;
  settings: CassandraSettings;
  tables: Map<string, Table>;
}

/**
 * Apache Cassandra (and compatible servers such as ScyllaDB and DataStax
 * Enterprise). Object paths are
 * `[keyspace, table]`; materialized views are listed too, as views. The
 * query editor runs CQL.
 *
 * Reads: without a filter or sort, a table is read in Cassandra's own pages
 * (token order). Filters and sorts run in Tessera over at most SCAN_LIMIT
 * rows, so they never scan a big table unbounded: there, equality filters
 * on every partition key column narrow the read to one partition first.
 *
 * Connection options: `host` ("localhost"), `port` (9042), `dataCenter`
 * ("datacenter1"), `keyspace`, `user`, `sslMode`.
 */
export class CassandraAdapter implements DatabaseAdapter {
  readonly engine = "cassandra" as const;
  readonly capabilities = capabilities;
  private state: State | undefined;

  async connect(config: ConnectionConfig, secret?: string, options?: ConnectOptions): Promise<void> {
    await this.disconnect();
    const settings = parseSettings(config);
    if (options?.via) settings.via = options.via;
    const client = new Client(clientOptions(settings, secret));
    try {
      await client.connect();
    } catch (err) {
      await client.shutdown().catch(() => undefined);
      throw mapCassandraError(err, this.context("connect", settings));
    }
    this.state = { client, settings, tables: new Map() };
  }

  async disconnect(): Promise<void> {
    const state = this.state;
    this.state = undefined;
    if (state) await state.client.shutdown().catch(() => undefined);
  }

  async ping(): Promise<void> {
    await this.execute("browse", "SELECT release_version FROM system.local");
  }

  async listNamespaces(parent?: ObjectRef): Promise<Namespace[]> {
    if (!parent) {
      const { rows } = await this.execute("browse", "SELECT keyspace_name FROM system_schema.keyspaces");
      const first = this.connected().settings.keyspace;
      return rows
        .map((r) => String(r["keyspace_name"]))
        .filter((name) => !isSystemKeyspace(name))
        .sort((a, b) => (a === first ? -1 : b === first ? 1 : a.localeCompare(b)))
        .map((name) => ({ path: [name], kind: "keyspace", hasChildren: true }));
    }
    if (parent.path.length !== 1) return [];
    const [keyspace] = parent.path as [string];
    const [tables, views] = await Promise.all([
      this.execute("browse", "SELECT table_name FROM system_schema.tables WHERE keyspace_name = ?", [keyspace]),
      this.execute("browse", "SELECT view_name FROM system_schema.views WHERE keyspace_name = ?", [keyspace]),
    ]);
    const children: Namespace[] = [
      ...tables.rows.map((r): Namespace => ({ path: [keyspace, String(r["table_name"])], kind: "table", hasChildren: false })),
      ...views.rows.map((r): Namespace => ({ path: [keyspace, String(r["view_name"])], kind: "view", hasChildren: false })),
    ];
    return children.sort((a, b) => a.path[1]!.localeCompare(b.path[1]!));
  }

  async describe(target: ObjectRef): Promise<ObjectInfo> {
    const table = await this.table(target, true);
    const keyFields = [...table.partitionKey, ...table.clusteringKey];
    // Cassandra has no NOT NULL on regular columns: one is nullable when a sampled row has no value in it.
    const { rows } = await this.execute("browse", `SELECT * FROM ${qualified(target)} LIMIT ${SAMPLE_SIZE}`);
    const fields = table.columns.map(({ name, type }): FieldInfo => {
      const isPrimaryKey = keyFields.includes(name);
      const nullable = !isPrimaryKey && (rows.length === 0 || rows.some((r) => r[name] === null || r[name] === undefined));
      return { name, type: typeName(type), nullable, isPrimaryKey };
    });
    const info: ObjectInfo = { ref: target, fields, keyFields, indexes: [{ name: "PRIMARY KEY", fields: keyFields, unique: true, primary: true }] };
    if (!table.isView) {
      const metadata = await this.connected().client.metadata.getTable(target.path[0]!, target.path[1]!);
      for (const index of metadata?.indexes ?? []) {
        info.indexes!.push({ name: index.name, fields: [index.target], unique: false, primary: false } satisfies IndexInfo);
      }
    }
    return info;
  }

  async read(target: ObjectRef, options: ReadOptions, operation?: OperationOptions): Promise<Page> {
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const table = await this.table(target);
    const fields = fieldsOf(table);
    checkFields(table, options.filters, options.sort);
    const limit = Math.min(Math.max(1, Math.floor(options.limit) || 1), MAX_PAGE_SIZE);
    const cursor = parseCursor(options.cursor);

    if (!options.filters?.length && !options.sort?.length) {
      if (cursor?.offset !== undefined) throw badCursor();
      const query = `SELECT * FROM ${qualified(target)}`;
      const result = await this.execute("read", query, [], { fetchSize: limit, ...(cursor?.pageState ? { pageState: cursor.pageState } : {}) }, signal);
      const page: Page = { records: result.rows.map((r) => toRecord(r, table.columns.map((c) => c.name))), fields };
      if (result.pageState) page.nextCursor = `p:${result.pageState}`;
      return page;
    }

    if (cursor?.pageState !== undefined) throw badCursor();
    const records: DataRecord[] = [];
    let scanned = 0;
    for await (const rows of this.scan(target, table, options.filters, signal)) {
      scanned += rows.length;
      if (scanned > SCAN_LIMIT) {
        throw new TesseraError(
          "invalid-input",
          `Tessera filters and sorts at most ${SCAN_LIMIT.toLocaleString("en-US")} rows of a Cassandra table, and this one has more. ` +
            `Filter on ${table.partitionKey.join(" and ")} with "equals" to read one partition, or use the query editor.`,
        );
      }
      records.push(...rows.filter((r) => (options.filters ?? []).every((f) => passes(r, f))));
    }
    if (options.sort?.length) records.sort((a, b) => compareRecords(a, b, options.sort!));
    const offset = cursor?.offset ?? 0;
    const page: Page = { records: records.slice(offset, offset + limit), fields };
    if (offset + limit < records.length) page.nextCursor = `o:${offset + limit}`;
    return page;
  }

  async *stream(source: StreamSource, operation?: OperationOptions): AsyncGenerator<RecordBatch> {
    const signal = operation?.signal;
    throwIfCancelled(signal);
    if (source.kind === "query") {
      let pageState: string | undefined;
      let first = true;
      do {
        const result = await this.execute("query", source.text, [], { fetchSize: FETCH_SIZE, ...(pageState ? { pageState } : {}) }, signal);
        const fields = resultFields(result);
        if (first || result.rows.length > 0) yield { fields, records: result.rows.map((r) => toRecord(r, fields.map((f) => f.name))) };
        first = false;
        pageState = result.pageState ?? undefined;
      } while (pageState);
      return;
    }
    const table = await this.table(source.target);
    const fields = fieldsOf(table);
    checkFields(table, source.filters, source.sort);
    const keep = (rows: DataRecord[]) => rows.filter((r) => (source.filters ?? []).every((f) => passes(r, f)));
    if (source.sort?.length) {
      const records: DataRecord[] = [];
      let scanned = 0;
      for await (const rows of this.scan(source.target, table, source.filters, signal)) {
        scanned += rows.length;
        if (scanned > STREAM_SORT_LIMIT) {
          throw new TesseraError(
            "invalid-input",
            `Tessera sorts at most ${STREAM_SORT_LIMIT.toLocaleString("en-US")} rows of a Cassandra table for an export, and this one has more. Export it without sorting.`,
          );
        }
        records.push(...keep(rows));
      }
      records.sort((a, b) => compareRecords(a, b, source.sort!));
      for (let i = 0; i === 0 || i < records.length; i += FETCH_SIZE) yield { fields, records: records.slice(i, i + FETCH_SIZE) };
      return;
    }
    let yielded = false;
    for await (const rows of this.scan(source.target, table, source.filters, signal)) {
      const records = keep(rows);
      if (records.length === 0) continue;
      yielded = true;
      yield { fields, records };
    }
    if (!yielded) yield { fields, records: [] };
  }

  async insert(target: ObjectRef, records: DataRecord[]): Promise<WriteResult> {
    const table = await this.table(target);
    const statements = records.map((record) => {
      const names = Object.keys(record);
      if (names.length === 0) throw new TesseraError("invalid-input", "A row needs at least its key columns.");
      const params = names.map((name) => prepareValue(record[name], columnType(table, name), name));
      return { query: `INSERT INTO ${qualified(target)} (${names.map(quote).join(", ")}) VALUES (${names.map(() => "?").join(", ")}) IF NOT EXISTS`, params };
    });
    let affected = 0;
    await this.runAll(statements, async ({ query, params }) => {
      const result = await this.execute("write", query, params, { prepare: true });
      if (!result.wasApplied()) throw new TesseraError("constraint-violation", "A row with this primary key already exists.");
      affected++;
    });
    return { affected };
  }

  async update(target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult> {
    const table = await this.table(target);
    const names = Object.keys(changes);
    if (names.length === 0) return { affected: 0 };
    const keyNames = [...table.partitionKey, ...table.clusteringKey];
    const changedKey = names.filter((n) => keyNames.includes(n));
    if (changedKey.length > 0) {
      throw new TesseraError("invalid-input", `Cassandra can't change primary key columns (${changedKey.join(", ")}). Delete the row and insert it again instead.`);
    }
    const where = whereKey(table, key);
    const params = [...names.map((name) => prepareValue(changes[name], columnType(table, name), name)), ...where.params];
    const query = `UPDATE ${qualified(target)} SET ${names.map((n) => `${quote(n)} = ?`).join(", ")} WHERE ${where.clause} IF EXISTS`;
    const result = await this.execute("write", query, params, { prepare: true });
    return { affected: result.wasApplied() ? 1 : 0 };
  }

  async delete(target: ObjectRef, keys: RecordKey[]): Promise<WriteResult> {
    const table = await this.table(target);
    const statements = keys.map((key) => {
      const where = whereKey(table, key);
      return { query: `DELETE FROM ${qualified(target)} WHERE ${where.clause} IF EXISTS`, params: where.params };
    });
    let affected = 0;
    await this.runAll(statements, async ({ query, params }) => {
      const result = await this.execute("write", query, params, { prepare: true });
      if (result.wasApplied()) affected++;
    });
    return { affected };
  }

  analyzeQuery(text: string): StatementAnalysis[] {
    return analyzeCql(text);
  }

  async runQuery(text: string, operation?: OperationOptions): Promise<ResultSet> {
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const started = performance.now();
    const statements = analyzeCql(text);
    if (statements.length === 0) throw new TesseraError("invalid-input", "There's no statement to run.");
    const results: StatementResult[] = [];
    for (const statement of statements) {
      const records: DataRecord[] = [];
      let fields: FieldInfo[] = [];
      let pageState: string | undefined;
      let truncated = false;
      let columns = false;
      let keyspace: string | undefined;
      do {
        const result = await this.execute("query", statement.text, [], { fetchSize: FETCH_SIZE, ...(pageState ? { pageState } : {}) }, signal);
        if (result.columns) {
          columns = true;
          fields = resultFields(result);
          const names = fields.map((f) => f.name);
          for (const row of result.rows) {
            if (records.length === MAX_QUERY_ROWS) {
              truncated = true;
              break;
            }
            records.push(toRecord(row, names));
          }
        }
        keyspace = (result.info as { keyspace?: string } | undefined)?.keyspace ?? keyspace;
        pageState = result.pageState ?? undefined;
        if (records.length >= MAX_QUERY_ROWS && pageState) truncated = true;
      } while (pageState && !truncated);
      const entry: StatementResult = { fields, records };
      if (truncated) entry.truncated = true;
      if (!columns) entry.note = statement.command === "USE" ? `Now using keyspace ${keyspace ?? statement.text.replace(/^USE\s+/i, "")}.` : "Done.";
      results.push(entry);
    }
    return { results, durationMs: Math.round(performance.now() - started) };
  }

  // --- Helpers ---

  private connected(): State {
    if (!this.state) throw new TesseraError("not-connected", "Not connected. Connect first.");
    return this.state;
  }

  private context(operation: ErrorContext["operation"], settings: CassandraSettings): ErrorContext {
    return { operation, server: describeServer(settings), user: settings.user };
  }

  /** Runs one statement, mapping errors; aborting `signal` stops waiting for it (Cassandra can't stop a running query). */
  private async execute(
    operation: ErrorContext["operation"],
    query: string,
    params: unknown[] = [],
    options: cassandra.QueryOptions = {},
    signal?: AbortSignal,
  ): Promise<cassandra.types.ResultSet> {
    const state = this.connected();
    throwIfCancelled(signal);
    const running = state.client.execute(query, params, { prepare: params.length > 0, ...options });
    try {
      return await (signal ? untilAborted(running, signal) : running);
    } catch (err) {
      throw mapCassandraError(err, this.context(operation, state.settings));
    }
  }

  /** A table's (or view's) columns, cached for a while unless `fresh`; `not-found` when it doesn't exist. */
  private async table(target: ObjectRef, fresh = false): Promise<Table> {
    const state = this.connected();
    if (target.path.length !== 2 || (target.kind !== "table" && target.kind !== "view")) {
      throw new TesseraError("invalid-input", "Choose a table or a view in a keyspace.");
    }
    const id = JSON.stringify(target.path);
    const cached = state.tables.get(id);
    if (cached && !fresh && Date.now() - cached.at < TABLE_TTL_MS) return cached;
    const [keyspace, name] = target.path as [string, string];
    let metadata: cassandra.metadata.DataCollection | null;
    try {
      metadata = await state.client.metadata.getTable(keyspace, name);
      if (!metadata) metadata = await (state.client.metadata.getMaterializedView as (ks: string, view: string) => Promise<cassandra.metadata.MaterializedView | null>)(keyspace, name);
    } catch (err) {
      throw mapCassandraError(err, this.context("browse", state.settings));
    }
    if (!metadata) throw new TesseraError("not-found", `There's no table or view "${name}" in keyspace "${keyspace}".`);
    const partitionKey = metadata.partitionKeys.map((c) => c.name);
    const clusteringKey = metadata.clusteringKeys.map((c) => c.name);
    const key = [...partitionKey, ...clusteringKey];
    const others = metadata.columns.filter((c) => !key.includes(c.name)).sort((a, b) => a.name.localeCompare(b.name));
    const byName = new Map(metadata.columns.map((c) => [c.name, c]));
    const columns = [...key.map((n) => byName.get(n)!), ...others].map((c) => ({ name: c.name, type: c.type as ColumnType }));
    const table: Table = { columns, partitionKey, clusteringKey, isView: "whereClause" in metadata, at: Date.now() };
    state.tables.set(id, table);
    return table;
  }

  /**
   * A table's rows, a round trip of FETCH_SIZE at a time. When `filters`
   * hold "equals" for every partition key column, only that partition is read.
   */
  private async *scan(target: ObjectRef, table: Table, filters: Filter[] | undefined, signal: AbortSignal | undefined): AsyncGenerator<DataRecord[]> {
    const names = table.columns.map((c) => c.name);
    const partition = table.partitionKey.map((name) => filters?.find((f) => f.field === name && f.op === "eq" && f.value !== null && f.value !== undefined));
    const narrowed = partition.every((f) => f !== undefined);
    const query = `SELECT * FROM ${qualified(target)}${narrowed ? ` WHERE ${table.partitionKey.map((n) => `${quote(n)} = ?`).join(" AND ")}` : ""}`;
    const params = narrowed ? partition.map((f) => prepareValue(f!.value, columnType(table, f!.field), f!.field)) : [];
    let pageState: string | undefined;
    do {
      const result = await this.execute("read", query, params, { prepare: true, fetchSize: FETCH_SIZE, ...(pageState ? { pageState } : {}) }, signal);
      yield result.rows.map((r) => toRecord(r, names));
      pageState = result.pageState ?? undefined;
    } while (pageState);
  }

  /** Runs `work` on every item, WRITE_CONCURRENCY at a time, stopping at the first failure. */
  private async runAll<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    let failed: unknown;
    const worker = async () => {
      while (failed === undefined && next < items.length) {
        const item = items[next++]!;
        try {
          await work(item);
        } catch (err) {
          failed ??= err;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(WRITE_CONCURRENCY, items.length) }, worker));
    if (failed !== undefined) throw failed;
  }
}

function clientOptions(settings: CassandraSettings, secret: string | undefined): cassandra.ClientOptions {
  const via = settings.via;
  const options: cassandra.ClientOptions = {
    contactPoints: [via ? via.host : settings.host],
    localDataCenter: settings.dataCenter,
    protocolOptions: { port: via ? via.port : settings.port },
    socketOptions: { connectTimeout: 10_000, readTimeout: 60_000 },
    queryOptions: { fetchSize: FETCH_SIZE },
  };
  if (settings.keyspace) options.keyspace = settings.keyspace;
  if (settings.user) options.authProvider = new auth.PlainTextAuthProvider(settings.user, secret ?? "");
  if (settings.sslMode !== "disable") {
    options.sslOptions = { rejectUnauthorized: settings.sslMode === "verify-full", servername: settings.host };
  }
  if (via) {
    // Only the tunnel's end is reachable: don't try the other nodes the cluster names.
    options.policies = { loadBalancing: new policies.loadBalancing.AllowListPolicy(new policies.loadBalancing.DCAwareRoundRobinPolicy(settings.dataCenter), [`${via.host}:${via.port}`]) };
  }
  return options;
}

/** `name` as a CQL identifier, quoted so case and odd characters are kept. */
export function quote(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function qualified(target: ObjectRef): string {
  return target.path.map(quote).join(".");
}

function fieldsOf(table: Table): FieldInfo[] {
  const key = [...table.partitionKey, ...table.clusteringKey];
  return table.columns.map(({ name, type }) => ({ name, type: typeName(type), nullable: !key.includes(name), isPrimaryKey: key.includes(name) }));
}

function resultFields(result: cassandra.types.ResultSet): FieldInfo[] {
  return (result.columns ?? []).map((c) => ({ name: c.name, type: typeName(c.type as ColumnType), nullable: true, isPrimaryKey: false }));
}

function columnType(table: Table, name: string): ColumnType {
  const column = table.columns.find((c) => c.name === name);
  if (!column) throw new TesseraError("invalid-input", `Unknown column "${name}".`);
  return column.type;
}

function checkFields(table: Table, filters: Filter[] | undefined, sort: ReadOptions["sort"]): void {
  for (const field of [...(filters ?? []).map((f) => f.field), ...(sort ?? []).map((s) => s.field)]) columnType(table, field);
}

/** The WHERE clause that picks one row: every primary key column must be given. */
function whereKey(table: Table, key: RecordKey): { clause: string; params: unknown[] } {
  const names = [...table.partitionKey, ...table.clusteringKey];
  const missing = names.filter((n) => key[n] === undefined || key[n] === null);
  if (missing.length > 0) throw new TesseraError("invalid-input", `A row's key needs ${missing.join(", ")}.`);
  const extra = Object.keys(key).filter((n) => !names.includes(n));
  if (extra.length > 0) throw new TesseraError("invalid-input", `${extra.join(", ")} isn't part of the primary key.`);
  return { clause: names.map((n) => `${quote(n)} = ?`).join(" AND "), params: names.map((n) => prepareValue(key[n], columnType(table, n), n)) };
}

interface Cursor {
  /** Cassandra's paging state, for reads it pages itself. */
  pageState?: string;
  /** Rows to skip, for reads Tessera filters or sorts. */
  offset?: number;
}

function parseCursor(cursor: string | undefined): Cursor | undefined {
  if (cursor === undefined) return undefined;
  if (/^p:[0-9a-f]+$/i.test(cursor)) return { pageState: cursor.slice(2) };
  if (/^o:\d+$/.test(cursor)) return { offset: Number(cursor.slice(2)) };
  throw badCursor();
}

function badCursor(): TesseraError {
  return new TesseraError("invalid-input", "This page's position is no longer valid. Reload the table.");
}

/** `promise`, or `CancelledError` as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new CancelledError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CancelledError());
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

const factory: AdapterFactory = {
  engine: "cassandra",
  displayName: "Apache Cassandra",
  capabilities,
  connectionFields,
  usesPassword: true,
  tunnelTarget(config: ConnectionConfig): Endpoint {
    const { host, port } = parseSettings(config);
    return { host, port };
  },
  isLocal: (config) => localWhen(() => isLoopbackHost(parseSettings(config).host)),
  create: () => new CassandraAdapter(),
};

export default factory;
export { analyzeCql } from "./cql.js";
export { parseSettings } from "./options.js";
export { mapCassandraError } from "./errors.js";
export { compareValues, passes, prepareValue, toJsonSafe, typeName } from "./values.js";
