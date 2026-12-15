import pg, { type FieldDef, type Pool, type PoolClient, type QueryResult } from "pg";
import Cursor from "pg-cursor";
import {
  createTableStatement,
  CancelledError,
  groupForeignKeys,
  analyzeSql,
  isTesseraError,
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
  type IndexInfo,
  type MigrationScript,
  type Namespace,
  newTablePath,
  type NewColumn,
  type ObjectInfo,
  type ObjectRef,
  type OperationOptions,
  type Page,
  type ReadOptions,
  type RecordBatch,
  type RecordKey,
  type ResultSet,
  type SchemaDiff,
  type SchemaSnapshot,
  type SchemaTable,
  type SchemaView,
  type StatementAnalysis,
  type StatementResult,
  type StreamSource,
  type WriteResult,
} from "@tessera/core";
import { changeStatements, inlineSql, prepareValue } from "./changes.js";
import { checkout, type Checkout } from "./checkout.js";
import { mapPgError, type ErrorContext } from "./errors.js";
import { migrationScript, objectDdl } from "./migration.js";
import { readSchema } from "./schema.js";
import { connectionFields, describeServer, parseSettings, poolConfig, type PostgresSettings } from "./options.js";
import { assertColumns, ident, keyCondition, orderClause, Params, qualified, whereClause } from "./sql.js";
import { toJsonSafe, typeParsers } from "./values.js";

/** Largest page `read` returns, whatever the caller asks for. */
export const MAX_PAGE_SIZE = 1000;
/** Rows kept per statement in `runQuery`; the rest are dropped and the result is marked truncated. */
export const MAX_QUERY_ROWS = 10_000;
/** Rows per batch from `stream`. */
const STREAM_BATCH = 1000;
/** Keys per DELETE statement. */
const DELETE_BATCH = 500;

const capabilities: AdapterCapabilities = {
  model: "relational",
  queryLanguage: "sql",
  transactions: true,
  schemas: true,
  streaming: true,
  schemaCompare: true,
  tableCreation: { types: { text: "text", integer: "bigint", number: "double precision", boolean: "boolean", date: "date", datetime: "timestamp" } },
};

type Queryable = Pool | PoolClient | pg.Client;

/** What `describe` and the read/write paths need to know about a table. */
interface TableInfo {
  oid: number;
  kind: "table" | "view";
  fields: FieldInfo[];
  keyFields: string[];
  columns: Set<string>;
  approximateCount?: number;
}

interface State {
  config: ConnectionConfig;
  secret: string | undefined;
  settings: PostgresSettings;
  /** One small pool per database on the server, opened on first use. */
  pools: Map<string, Pool>;
  /**
   * The query editor's own connection, kept open so that BEGIN / COMMIT
   * across several runs behave like psql.
   */
  queryClient?: Promise<pg.Client>;
  typeNames?: Promise<Map<number, string>>;
}

/**
 * PostgreSQL. Object paths are `[database, schema, table]`; databases other
 * than the configured one are opened on demand.
 *
 * Connection options: `host`, `port` (5432), `database` ("postgres"),
 * `user` ("postgres"), `sslMode` (see `PostgresSettings`).
 */
export class PostgresAdapter implements DatabaseAdapter {
  readonly engine = "postgres" as const;
  readonly capabilities = capabilities;
  private state: State | undefined;

  async connect(config: ConnectionConfig, secret?: string, options?: ConnectOptions): Promise<void> {
    const settings = { ...parseSettings(config), ...(options?.via ? { via: options.via } : {}) };
    const state: State = { config, secret, settings, pools: new Map() };
    const ctx = this.context(state, "connect", settings.database);
    try {
      await this.poolFor(state, settings.database).query("SELECT 1");
    } catch (err) {
      await endPools(state);
      throw mapPgError(err, ctx);
    }
    this.state = state;
  }

  async disconnect(): Promise<void> {
    const state = this.state;
    this.state = undefined;
    if (state) await endPools(state);
  }

  async ping(): Promise<void> {
    const state = this.connected();
    await this.run(state, "browse", state.settings.database, (q) => q.query("SELECT 1"));
  }

  async listNamespaces(parent?: ObjectRef): Promise<Namespace[]> {
    const state = this.connected();
    if (!parent) {
      try {
        const { rows } = await this.poolFor(state, state.settings.database).query<{ datname: string }>(
          "SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname",
        );
        return rows.map((r) => ({ path: [r.datname], kind: "database", hasChildren: true }));
      } catch {
        // Some hosted servers hide pg_database; show the configured database only.
        return [{ path: [state.settings.database], kind: "database", hasChildren: true }];
      }
    }

    const [database, schema, ...rest] = parent.path;
    if (parent.kind === "database" && database && schema === undefined) {
      return this.run(state, "browse", database, async (q) => {
        const { rows } = await q.query<{ nspname: string }>(
          `SELECT nspname FROM pg_namespace
           WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
           ORDER BY nspname`,
        );
        return rows.map((r) => ({ path: [database, r.nspname], kind: "schema", hasChildren: true }));
      });
    }
    if (parent.kind === "schema" && database && schema && rest.length === 0) {
      return this.run(state, "browse", database, async (q) => {
        const { rows } = await q.query<{ relname: string; relkind: string }>(
          `SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition
           ORDER BY c.relname`,
          [schema],
        );
        return rows.map((r) => ({
          path: [database, schema, r.relname],
          kind: r.relkind === "v" || r.relkind === "m" ? "view" : "table",
          hasChildren: false,
        }));
      });
    }
    return [];
  }

  async createTable(parent: ObjectRef, name: string, columns: NewColumn[]): Promise<ObjectRef> {
    const state = this.connected();
    const [database, schema] = newTablePath(parent, 2, name, "a schema") as [string, string, string];
    const statement = createTableStatement(qualified(schema, name), columns, ident);
    await this.run(state, "write", database, (q) => q.query(statement));
    return { path: [database, schema, name], kind: "table" };
  }

  async describe(target: ObjectRef): Promise<ObjectInfo> {
    const state = this.connected();
    const [database] = splitTable(target);
    return this.run(state, "browse", database, async (q) => {
      const info = await tableInfo(q, target);
      const { rows } = await q.query<{ name: string; unique: boolean; primary: boolean; fields: string[] }>(
        `SELECT ic.relname AS name, i.indisunique AS unique, i.indisprimary AS primary,
                ARRAY(SELECT pg_get_indexdef(i.indexrelid, k, true) FROM generate_series(1, i.indnkeyatts) AS k ORDER BY k) AS fields
         FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
         WHERE i.indrelid = $1 ORDER BY i.indisprimary DESC, ic.relname`,
        [info.oid],
      );
      const indexes: IndexInfo[] = rows.map((r) => ({ name: r.name, fields: r.fields, unique: r.unique, primary: r.primary }));
      // A key that refers to a partitioned table has a copy for each partition (conparentid set): only the key itself counts.
      const keys = await q.query<{ name: string; schema: string; table: string; field: string; referenced: string }>(
        `SELECT con.conname AS name, rn.nspname AS schema, rc.relname AS table, a.attname AS field, ra.attname AS referenced
         FROM pg_constraint con
         CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(attnum, refnum, position)
         JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
         JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = k.refnum
         JOIN pg_class rc ON rc.oid = con.confrelid
         JOIN pg_namespace rn ON rn.oid = rc.relnamespace
         WHERE con.conrelid = $1 AND con.contype = 'f' AND con.conparentid = 0
         ORDER BY con.conname, k.position`,
        [info.oid],
      );
      const foreignKeys = groupForeignKeys(
        keys.rows.map((r) => ({ name: r.name, field: r.field, references: { path: [database, r.schema, r.table], kind: "table" }, referencedField: r.referenced })),
      );
      return {
        ref: target,
        fields: info.fields,
        keyFields: info.keyFields,
        ...(info.approximateCount === undefined ? {} : { approximateCount: info.approximateCount }),
        indexes,
        ...(info.kind === "table" ? { foreignKeys } : {}),
      };
    });
  }

  async read(target: ObjectRef, options: ReadOptions, operation?: OperationOptions): Promise<Page> {
    const state = this.connected();
    const [database, schema, table] = splitTable(target);
    return this.run(
      state,
      "read",
      database,
      async (q) => {
        const info = await tableInfo(q, target);
        assertColumns([...(options.filters ?? []), ...(options.sort ?? [])].map((x) => x.field), info.columns);

        const offset = parseCursor(options.cursor);
        const limit = Math.min(Math.max(1, Math.floor(options.limit)), MAX_PAGE_SIZE);
        const params = new Params();
        // Views have no ctid; ordering by every column keeps paging stable for distinct rows.
        const fallback = info.kind === "view" ? info.fields.map((_, i) => String(i + 1)).join(", ") : "ctid";
        const sql =
          `SELECT * FROM ${qualified(schema, table)}` +
          whereClause(options.filters, params) +
          orderClause(options.sort, info.keyFields, fallback) +
          ` LIMIT ${params.add(limit + 1)} OFFSET ${params.add(offset)}`;
        const { rows } = await q.query(sql, params.values);

        const records = rows.slice(0, limit).map((r) => toJsonSafe(r) as DataRecord);
        const page: Page = { records, fields: info.fields };
        if (rows.length > limit) page.nextCursor = String(offset + limit);
        return page;
      },
      operation?.signal,
    );
  }

  async insert(target: ObjectRef, records: DataRecord[]): Promise<WriteResult> {
    const state = this.connected();
    const [database] = splitTable(target);
    return this.run(state, "write", database, async (q) => ({ affected: await insertRows(q, target, await tableInfo(q, target), records) }));
  }

  async update(target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult> {
    const state = this.connected();
    const [database] = splitTable(target);
    return this.run(state, "write", database, async (q) => ({
      affected: await updateRow(q, target, await tableInfo(q, target), key, changes),
    }));
  }

  async delete(target: ObjectRef, keys: RecordKey[]): Promise<WriteResult> {
    const state = this.connected();
    const [database] = splitTable(target);
    return this.run(state, "write", database, async (q) => {
      const info = await tableInfo(q, target);
      return { affected: await inTransaction(q, () => deleteRows(q, target, info, keys)) };
    });
  }

  /**
   * Runs every change in one transaction. An update or delete that matches no
   * row (someone else changed or deleted it) rolls everything back, as does
   * any failing statement; the error names the change that failed.
   */
  async applyChanges(target: ObjectRef, changes: ChangeSet): Promise<ChangeSetResult> {
    const state = this.connected();
    const [database, schema, table] = splitTable(target);
    const ctx = this.context(state, "write", database);
    return this.run(state, "write", database, async (q) => {
      const info = await tableInfo(q, target);
      const statements = changeStatements(schema, table, info, changes);
      return inTransaction(q, async () => {
        const result: ChangeSetResult = { deleted: 0, updated: 0, inserted: 0 };
        for (const st of statements) {
          let affected: number;
          try {
            affected = (await q.query(st.text, st.values)).rowCount ?? 0;
          } catch (err) {
            const mapped = mapPgError(err, ctx);
            if (!isTesseraError(mapped)) throw mapped;
            throw new TesseraError(mapped.code, `Couldn't ${st.kind} ${st.subject}: ${mapped.message}`, {
              ...(mapped.detail ? { detail: mapped.detail } : {}),
              cause: err,
            });
          }
          if (affected === 0 && st.kind !== "insert") {
            throw new TesseraError("not-found", `Couldn't ${st.kind} ${st.subject}: it no longer exists. It may have been changed or deleted elsewhere; reload and try again.`);
          }
          result[st.kind === "delete" ? "deleted" : st.kind === "update" ? "updated" : "inserted"] += affected;
        }
        return result;
      });
    });
  }

  async readSchema(schema: ObjectRef, operation?: OperationOptions): Promise<SchemaSnapshot> {
    const state = this.connected();
    const [database, name] = splitSchema(schema);
    return this.run(state, "browse", database, (q) => readSchema(q as PoolClient, name), operation?.signal);
  }

  objectDdl(object: { table: SchemaTable } | { view: SchemaView }): string {
    return objectDdl(object);
  }

  migrationScript(diff: SchemaDiff, schema: ObjectRef): MigrationScript {
    return migrationScript(diff, splitSchema(schema)[1]);
  }

  analyzeQuery(text: string): StatementAnalysis[] {
    return analyzeSql(text, { dollarQuotes: true });
  }

  async previewChanges(target: ObjectRef, changes: ChangeSet): Promise<string[]> {
    const state = this.connected();
    const [database, schema, table] = splitTable(target);
    return this.run(state, "read", database, async (q) => {
      const info = await tableInfo(q, target);
      return [
        "BEGIN",
        ...changeStatements(schema, table, info, changes).map((st) => `${inlineSql(st.text, st.values)};`),
        "COMMIT",
      ].map((line) => (line.endsWith(";") ? line : `${line};`));
    });
  }

  async runQuery(text: string, operation?: OperationOptions): Promise<ResultSet> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const ctx = this.context(state, "query", state.settings.database);
    const started = performance.now();

    let client: pg.Client;
    try {
      client = await this.queryClient(state);
    } catch (err) {
      throw mapPgError(err, ctx);
    }
    const typeNames = await this.typeNames(state).catch(() => new Map<number, string>());

    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      void cancelBackend(state, client);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const raw = (await client.query({ text, rowMode: "array" })) as unknown as QueryResult<unknown[]> | QueryResult<unknown[]>[];
      const results = (Array.isArray(raw) ? raw : [raw]).map((r) => statementResult(r, typeNames));
      return { results, durationMs: Math.round(performance.now() - started) };
    } catch (err) {
      if (cancelled) throw new CancelledError();
      const mapped = mapPgError(err, ctx);
      // Like psql, the session stays in a failed transaction (e.g. a script's BEGIN ran, then a
      // statement failed and the rest, COMMIT included, was skipped). Say so, or every later query fails.
      if (isTesseraError(mapped) && (await inFailedTransaction(client))) {
        throw new TesseraError(mapped.code, mapped.message, {
          detail: [mapped.detail, FAILED_TRANSACTION].filter(Boolean).join("\n"),
          cause: err,
        });
      }
      throw mapped;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Reads through a cursor (the extended protocol's row limit, so no
   * transaction is needed) on a pooled connection. Stopping early drops
   * that connection, which stops the statement on the server.
   */
  async *stream(source: StreamSource, operation?: OperationOptions): AsyncGenerator<RecordBatch> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const database = source.kind === "read" ? splitTable(source.target)[0] : state.settings.database;
    const ctx = this.context(state, source.kind === "read" ? "read" : "query", database);
    let loan: Checkout;
    try {
      loan = await checkout(this.poolFor(state, database));
    } catch (err) {
      throw mapPgError(err, ctx);
    }
    const { client } = loan;
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      void cancelBackend(state, client);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let finished = false;
    try {
      let sql: string;
      let values: unknown[] = [];
      let known: Map<string, FieldInfo> | undefined;
      if (source.kind === "read") {
        const [, schema, table] = splitTable(source.target);
        const info = await tableInfo(client, source.target);
        assertColumns([...(source.filters ?? []), ...(source.sort ?? [])].map((x) => x.field), info.columns);
        const params = new Params();
        // Rows come in the table's own order unless the grid sorts them: sorting a whole table just to export it is slow.
        sql = `SELECT * FROM ${qualified(schema, table)}` + whereClause(source.filters, params) + (source.sort?.length ? orderClause(source.sort, info.keyFields, "") : "");
        values = params.values;
        known = new Map(info.fields.map((f) => [f.name, f]));
      } else {
        sql = source.text;
      }
      const typeNames = await this.typeNames(state).catch(() => new Map<number, string>());
      const cursor = client.query(new Cursor<unknown[]>(sql, values, { rowMode: "array" }));
      let fields: FieldInfo[] | undefined;
      for (let first = true; ; first = false) {
        const { rows, result } = await readCursor(cursor, STREAM_BATCH);
        // Between reads the statement is idle on the server, where pg_cancel_backend can't reach it.
        if (cancelled) throw new CancelledError();
        fields ??= resultFields(result.fields, typeNames).map((f) => known?.get(f.name) ?? f);
        // An empty result still says what its columns are.
        if (rows.length === 0 && !first) break;
        const names = fields.map((f) => f.name);
        yield { fields, records: rows.map((row) => Object.fromEntries(names.map((name, i) => [name, toJsonSafe(row[i])]))) };
        if (rows.length < STREAM_BATCH) break;
      }
      await cursor.close();
      finished = true;
    } catch (err) {
      if (cancelled) throw new CancelledError();
      throw mapPgError(err, ctx);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // A connection left mid-statement can't be reused.
      loan.release(!finished);
    }
  }

  // --- internals ---

  private connected(): State {
    if (!this.state) throw new TesseraError("not-connected", "Not connected.");
    return this.state;
  }

  private context(state: State, operation: ErrorContext["operation"], database: string): ErrorContext {
    return { operation, server: describeServer(state.settings), user: state.settings.user, database };
  }

  private poolFor(state: State, database: string): Pool {
    let pool = state.pools.get(database);
    if (!pool) {
      pool = new pg.Pool({ ...poolConfig(state.settings, state.secret, database), types: typeParsers });
      // Idle connections dropped by the server must not crash the app; the next query reconnects.
      pool.on("error", () => undefined);
      state.pools.set(database, pool);
    }
    return pool;
  }

  /**
   * Runs `work` on a connection to `database`, mapping errors. With a signal,
   * aborting cancels the statement on the server (pg_cancel_backend).
   */
  private async run<T>(
    state: State,
    operation: ErrorContext["operation"],
    database: string,
    work: (q: Queryable) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    throwIfCancelled(signal);
    const ctx = this.context(state, operation, database);
    let loan: Checkout;
    try {
      loan = await checkout(this.poolFor(state, database));
    } catch (err) {
      throw mapPgError(err, ctx);
    }
    const { client } = loan;
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      void cancelBackend(state, client);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await work(client);
    } catch (err) {
      if (cancelled) throw new CancelledError();
      throw mapPgError(err, ctx);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // A connection whose statement was cancelled may be mid-protocol; don't reuse it.
      loan.release(cancelled);
    }
  }

  private queryClient(state: State): Promise<pg.Client> {
    if (!state.queryClient) {
      const client = new pg.Client({ ...poolConfig(state.settings, state.secret, state.settings.database), types: typeParsers });
      const forget = () => {
        if (state.queryClient === pending) delete state.queryClient;
      };
      client.on("error", forget);
      client.on("end", forget);
      const pending: Promise<pg.Client> = client.connect().then(
        () => client,
        (err: unknown) => {
          forget();
          throw err;
        },
      );
      state.queryClient = pending;
    }
    return state.queryClient;
  }

  private typeNames(state: State): Promise<Map<number, string>> {
    state.typeNames ??= this.poolFor(state, state.settings.database)
      .query<{ oid: number; name: string }>("SELECT oid::int AS oid, format_type(oid, NULL) AS name FROM pg_type")
      .then(({ rows }) => new Map(rows.map((r) => [r.oid, r.name])));
    return state.typeNames;
  }
}

const factory: AdapterFactory = {
  engine: "postgres",
  displayName: "PostgreSQL",
  capabilities,
  connectionFields,
  usesPassword: true,
  tunnelTarget: (config) => {
    const { host, port } = parseSettings(config);
    return { host, port };
  },
  isLocal: (config) => localWhen(() => isLoopbackHost(parseSettings(config).host)),
  create: () => new PostgresAdapter(),
};
export default factory;

// --- helpers ---

async function endPools(state: State): Promise<void> {
  const queryClient = state.queryClient;
  delete state.queryClient;
  await Promise.all([
    ...[...state.pools.values()].map((p) => p.end().catch(() => undefined)),
    queryClient?.then((c) => c.end()).catch(() => undefined),
  ]);
  state.pools.clear();
}

/** Asks the server to stop the statement running on `client`, over a separate short-lived connection. */
async function cancelBackend(state: State, client: Queryable): Promise<void> {
  const pid = (client as unknown as { processID?: number }).processID;
  if (!pid) return;
  const canceller = new pg.Client(poolConfig(state.settings, state.secret, state.settings.database));
  // A dropped connection must not become an uncaught exception.
  canceller.on("error", () => undefined);
  try {
    await canceller.connect();
    await canceller.query("SELECT pg_cancel_backend($1)", [pid]);
  } catch {
    // Best effort: the session manager has already reported the call as cancelled.
  } finally {
    await canceller.end().catch(() => undefined);
  }
}

function splitTable(target: ObjectRef): [database: string, schema: string, table: string] {
  const [database, schema, table, ...rest] = target.path;
  if (!database || !schema || !table || rest.length > 0 || (target.kind !== "table" && target.kind !== "view")) {
    throw new TesseraError("invalid-input", "Expected a table or view path: database, schema, table.");
  }
  return [database, schema, table];
}

export const FAILED_TRANSACTION =
  "The transaction this ran in has failed, so Postgres ignores everything else until it ends. Run ROLLBACK to end it: nothing done in it is kept.";

/** Whether the session is in a transaction that an error aborted (Postgres then refuses every statement but ROLLBACK). */
function inFailedTransaction(client: pg.Client): Promise<boolean> {
  return client.query("SELECT 1").then(
    () => false,
    (err: unknown) => (err as { code?: unknown } | null)?.code === "25P02",
  );
}

function splitSchema(target: ObjectRef): [database: string, schema: string] {
  const [database, schema, ...rest] = target.path;
  if (!database || !schema || rest.length > 0 || target.kind !== "schema") {
    throw new TesseraError("invalid-input", "Expected a schema path: database, schema.");
  }
  return [database, schema];
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new TesseraError("invalid-input", "Invalid page cursor.");
  return offset;
}

async function tableInfo(q: Queryable, target: ObjectRef): Promise<TableInfo> {
  const [, schema, table] = splitTable(target);
  const { rows } = await q.query<{
    oid: number;
    relkind: string;
    reltuples: number;
    name: string;
    type: string;
    nullable: boolean;
    pk_ord: number | null;
  }>(
    `SELECT c.oid::int AS oid, c.relkind, c.reltuples, a.attname AS name,
            format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
            (SELECT k.ord FROM pg_index i, unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
             WHERE i.indrelid = c.oid AND i.indisprimary AND k.attnum = a.attnum) AS pk_ord
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
     ORDER BY a.attnum`,
    [schema, table],
  );
  const first = rows[0];
  if (!first) throw new TesseraError("not-found", `"${schema}.${table}" doesn't exist.`);

  const fields: FieldInfo[] = rows.map((r) => ({ name: r.name, type: r.type, nullable: r.nullable, isPrimaryKey: r.pk_ord !== null }));
  const keyFields = rows
    .filter((r) => r.pk_ord !== null)
    .sort((a, b) => a.pk_ord! - b.pk_ord!)
    .map((r) => r.name);
  const isView = first.relkind === "v" || first.relkind === "m";
  const counted = (first.relkind === "r" || first.relkind === "p" || first.relkind === "m") && first.reltuples >= 0;
  return {
    oid: first.oid,
    kind: isView ? "view" : "table",
    fields,
    keyFields,
    columns: new Set(fields.map((f) => f.name)),
    ...(counted ? { approximateCount: Math.round(first.reltuples) } : {}),
  };
}

async function insertRows(q: Queryable, target: ObjectRef, info: TableInfo, records: DataRecord[]): Promise<number> {
  if (records.length === 0) return 0;
  const [, schema, table] = splitTable(target);
  const used = new Set(records.flatMap((r) => Object.keys(r)));
  assertColumns(used, info.columns);
  const columns = info.fields.map((f) => f.name).filter((name) => used.has(name));
  if (columns.length === 0) {
    let count = 0;
    for (let i = 0; i < records.length; i++) count += (await q.query(`INSERT INTO ${qualified(schema, table)} DEFAULT VALUES`)).rowCount ?? 0;
    return count;
  }
  const params = new Params();
  const values = records
    .map((r) => `(${columns.map((c) => (Object.hasOwn(r, c) ? params.add(prepareValue(info.fields, c, r[c])) : "DEFAULT")).join(", ")})`)
    .join(", ");
  const sql = `INSERT INTO ${qualified(schema, table)} (${columns.map(ident).join(", ")}) VALUES ${values}`;
  return (await q.query(sql, params.values)).rowCount ?? 0;
}

async function updateRow(q: Queryable, target: ObjectRef, info: TableInfo, key: RecordKey, changes: DataRecord): Promise<number> {
  const [, schema, table] = splitTable(target);
  assertColumns([...Object.keys(key), ...Object.keys(changes)], info.columns);
  const entries = Object.entries(changes);
  if (entries.length === 0) return 0;
  const params = new Params();
  const set = entries.map(([field, value]) => `${ident(field)} = ${params.add(prepareValue(info.fields, field, value))}`).join(", ");
  const sql = `UPDATE ${qualified(schema, table)} SET ${set} WHERE ${keyCondition(key, params)}`;
  return (await q.query(sql, params.values)).rowCount ?? 0;
}

async function deleteRows(q: Queryable, target: ObjectRef, info: TableInfo, keys: RecordKey[]): Promise<number> {
  const [, schema, table] = splitTable(target);
  assertColumns(new Set(keys.flatMap((k) => Object.keys(k))), info.columns);
  let deleted = 0;
  for (let i = 0; i < keys.length; i += DELETE_BATCH) {
    const params = new Params();
    const where = keys
      .slice(i, i + DELETE_BATCH)
      .map((k) => `(${keyCondition(k, params)})`)
      .join(" OR ");
    deleted += (await q.query(`DELETE FROM ${qualified(schema, table)} WHERE ${where}`, params.values)).rowCount ?? 0;
  }
  return deleted;
}

async function inTransaction<T>(q: Queryable, work: () => Promise<T>): Promise<T> {
  await q.query("BEGIN");
  try {
    const result = await work();
    await q.query("COMMIT");
    return result;
  } catch (err) {
    await q.query("ROLLBACK").catch(() => undefined);
    throw err;
  }
}

/** A result's columns. They can repeat ("id" from two joined tables); all are kept, as id, id_2, …. */
function resultFields(defs: FieldDef[] | undefined, typeNames: Map<number, string>): FieldInfo[] {
  const seen = new Map<string, number>();
  return (defs ?? []).map((f) => {
    const n = (seen.get(f.name) ?? 0) + 1;
    seen.set(f.name, n);
    return { name: n === 1 ? f.name : `${f.name}_${n}`, type: typeNames.get(f.dataTypeID) ?? String(f.dataTypeID), nullable: true, isPrimaryKey: false };
  });
}

/** The next rows from `cursor`, with the result's column descriptions. */
function readCursor(cursor: Cursor<unknown[]>, count: number): Promise<{ rows: unknown[][]; result: QueryResult }> {
  return new Promise((resolve, reject) => {
    cursor.read(count, (err, rows, result) => (err ? reject(err) : resolve({ rows, result })));
  });
}

function statementResult(result: QueryResult<unknown[]>, typeNames: Map<number, string>): StatementResult {
  if (!result.fields?.length) {
    return { fields: [], records: [], ...(result.rowCount === null ? {} : { affected: result.rowCount }) };
  }
  const fields = resultFields(result.fields, typeNames);
  const names = fields.map((f) => f.name);
  const kept = result.rows.slice(0, MAX_QUERY_ROWS);
  const records = kept.map((row) => Object.fromEntries(names.map((name, i) => [name, toJsonSafe(row[i])])));
  const out: StatementResult = { fields, records };
  if (result.command !== "SELECT" && result.rowCount !== null) out.affected = result.rowCount;
  if (result.rows.length > MAX_QUERY_ROWS) out.truncated = true;
  return out;
}
