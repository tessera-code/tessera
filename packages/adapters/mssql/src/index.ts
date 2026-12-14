import sql from "mssql";
import {
  createTableStatement,
  analyzeSql,
  CancelledError,
  groupForeignKeys,
  isTesseraError,
  ReadOnlyConnectionError,
  splitTsqlBatches,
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
  type StatementAnalysis,
  type StatementResult,
  type StreamSource,
  type WriteResult,
} from "@tessera/core";
import { mapMssqlError, type ErrorContext } from "./errors.js";
import { connectionFields, describeServer, parseSettings, poolConfig, tunnelTarget, type MssqlSettings } from "./options.js";
import { assertColumns, changeStatements, ident, inlineSql, insertStatement, keyCondition, orderClause, Params, prepareValue, qualified, whereClause } from "./sql.js";
import { columnType, exactSelect, toJsonSafe, type ColumnType } from "./values.js";

/** Largest page `read` returns, whatever the caller asks for. */
export const MAX_PAGE_SIZE = 1000;
/** Rows kept per result in `runQuery`; the rest are dropped and the result is marked truncated. */
export const MAX_QUERY_ROWS = 10_000;
/** Rows per batch from `stream`. */
const STREAM_BATCH = 1000;
/** Keys per DELETE statement (SQL Server allows 2100 parameters per request). */
const DELETE_BATCH = 500;
/** Databases every server has, hidden from the tree. */
const SYSTEM_DATABASES = new Set(["master", "tempdb", "model", "msdb"]);
const DIALECT = { tsql: true };

const capabilities: AdapterCapabilities = {
  model: "relational",
  queryLanguage: "sql",
  transactions: true,
  schemas: true,
  streaming: true,
  tableCreation: { types: { text: "nvarchar(max)", integer: "bigint", number: "float", boolean: "bit", date: "date", datetime: "datetime2" } },
};

interface TableInfo {
  kind: "table" | "view";
  fields: FieldInfo[];
  types: Map<string, ColumnType>;
  keyFields: string[];
  columns: Set<string>;
  approximateCount?: number;
}

interface State {
  settings: MssqlSettings;
  config: ConnectionConfig;
  secret: string | undefined;
  pool: sql.ConnectionPool;
  /** The query editor's own connection (a pool of one), so its session (temp tables, SET, transactions) lasts across runs. */
  queryPool?: Promise<sql.ConnectionPool>;
}

/**
 * SQL Server and Azure SQL. Object paths are `[database, schema, table]`;
 * every database the login can open is reachable through one connection,
 * using three-part names.
 *
 * SQL Server has no read-only sessions, so read-only connections are kept
 * read-only here (and in the app) by refusing statements that write.
 */
export class MssqlAdapter implements DatabaseAdapter {
  readonly engine = "mssql" as const;
  readonly capabilities = capabilities;
  private state: State | undefined;

  async connect(config: ConnectionConfig, secret?: string, options?: ConnectOptions): Promise<void> {
    const settings = { ...parseSettings(config), ...(options?.via ? { via: options.via } : {}) };
    const pool = new sql.ConnectionPool(poolConfig(settings, secret, { max: 4, requestTimeout: 60_000 }));
    pool.on("error", () => undefined); // reported by the request that hits it
    try {
      await pool.connect();
      await pool.request().query("SELECT 1");
    } catch (err) {
      await pool.close().catch(() => undefined);
      throw mapMssqlError(err, context(settings, "connect"));
    }
    this.state = { settings, config, secret, pool };
  }

  async disconnect(): Promise<void> {
    const state = this.state;
    this.state = undefined;
    if (!state) return;
    const query = state.queryPool;
    delete state.queryPool;
    await Promise.all([state.pool.close().catch(() => undefined), query?.then((p) => p.close()).catch(() => undefined)]);
  }

  async ping(): Promise<void> {
    const state = this.connected();
    await this.run(state, "browse", (r) => r.query("SELECT 1"));
  }

  async listNamespaces(parent?: ObjectRef): Promise<Namespace[]> {
    const state = this.connected();
    if (!parent) {
      return this.run(state, "browse", async (r) => {
        const { recordset } = await r.query<{ name: string }>(
          "SELECT name FROM sys.databases WHERE HAS_DBACCESS(name) = 1 AND state = 0 ORDER BY name",
        );
        const own = state.settings.database;
        return recordset
          .map((row) => row.name)
          .filter((name) => !SYSTEM_DATABASES.has(name.toLowerCase()) || name === own)
          .map((name) => ({ path: [name], kind: "database" as const, hasChildren: true }));
      });
    }
    const [database, schema, ...rest] = parent.path;
    if (parent.kind === "database" && database && !schema) {
      return this.run(state, "browse", async (r) => {
        // dbo and user schemas; not sys, INFORMATION_SCHEMA, guest or the db_* role schemas.
        const { recordset } = await r.query<{ name: string }>(
          `SELECT name FROM ${ident(database)}.sys.schemas WHERE schema_id = 1 OR (schema_id >= 5 AND schema_id < 16384) ORDER BY name`,
        );
        return recordset.map((row) => ({ path: [database, row.name], kind: "schema" as const, hasChildren: true }));
      });
    }
    if (parent.kind === "schema" && database && schema && rest.length === 0) {
      return this.run(state, "browse", async (r) => {
        r.input("schema", schema);
        const { recordset } = await r.query<{ name: string; type: string }>(
          `SELECT o.name, RTRIM(o.type) AS type FROM ${ident(database)}.sys.objects o
           JOIN ${ident(database)}.sys.schemas s ON s.schema_id = o.schema_id
           WHERE s.name = @schema AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0 ORDER BY o.name`,
        );
        return recordset.map((row) => ({ path: [database, schema, row.name], kind: row.type === "V" ? ("view" as const) : ("table" as const), hasChildren: false }));
      });
    }
    return [];
  }

  async createTable(parent: ObjectRef, name: string, columns: NewColumn[]): Promise<ObjectRef> {
    const state = this.connected();
    this.assertWritable(state);
    const [database, schema] = newTablePath(parent, 2, name, "a schema") as [string, string, string];
    const statement = createTableStatement(qualified(database, schema, name), columns, ident);
    await this.run(state, "write", (r) => r.query(statement));
    return { path: [database, schema, name], kind: "table" };
  }

  async describe(target: ObjectRef): Promise<ObjectInfo> {
    const state = this.connected();
    const [database, schema, table] = splitTable(target);
    return this.run(state, "browse", async () => {
      const info = await this.tableInfo(state, target);
      const result: ObjectInfo = { ref: target, fields: info.fields, keyFields: info.keyFields };
      if (info.approximateCount !== undefined) result.approximateCount = info.approximateCount;
      if (info.kind === "view") return result;
      const r = state.pool.request();
      r.input("name", `${ident(database)}.${ident(schema)}.${ident(table)}`);
      const { recordset } = await r.query<{ name: string; is_unique: boolean; is_primary_key: boolean; column: string }>(
        `SELECT i.name, i.is_unique, i.is_primary_key, c.name AS [column]
         FROM ${ident(database)}.sys.indexes i
         JOIN ${ident(database)}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
         JOIN ${ident(database)}.sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
         WHERE i.object_id = OBJECT_ID(@name) AND i.type > 0 AND ic.is_included_column = 0
         ORDER BY i.is_primary_key DESC, i.name, ic.key_ordinal`,
      );
      const byName = new Map<string, IndexInfo>();
      for (const row of recordset) {
        let index = byName.get(row.name);
        if (!index) byName.set(row.name, (index = { name: row.name, fields: [], unique: row.is_unique, primary: row.is_primary_key }));
        index.fields.push(row.column);
      }
      result.indexes = [...byName.values()];

      const keys = state.pool.request();
      keys.input("name", `${ident(database)}.${ident(schema)}.${ident(table)}`);
      const db = ident(database);
      const fk = await keys.query<{ name: string; schema: string; table: string; field: string; referenced: string }>(
        `SELECT fk.name, rs.name AS [schema], rt.name AS [table], pc.name AS field, rc.name AS referenced
         FROM ${db}.sys.foreign_keys fk
         JOIN ${db}.sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
         JOIN ${db}.sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
         JOIN ${db}.sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
         JOIN ${db}.sys.objects rt ON rt.object_id = fk.referenced_object_id
         JOIN ${db}.sys.schemas rs ON rs.schema_id = rt.schema_id
         WHERE fk.parent_object_id = OBJECT_ID(@name)
         ORDER BY fk.name, fkc.constraint_column_id`,
      );
      result.foreignKeys = groupForeignKeys(
        fk.recordset.map((r) => ({ name: r.name, field: r.field, references: { path: [database, r.schema, r.table], kind: "table" }, referencedField: r.referenced })),
      );
      return result;
    });
  }

  async read(target: ObjectRef, options: ReadOptions, operation?: OperationOptions): Promise<Page> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const [database, schema, table] = splitTable(target);
    return this.run(
      state,
      "read",
      async (r) => {
        const info = await this.tableInfo(state, target);
        assertColumns([...(options.filters ?? []), ...(options.sort ?? [])].map((x) => x.field), info.columns);
        const offset = parseCursor(options.cursor);
        const limit = Math.min(Math.max(1, Math.floor(options.limit)), MAX_PAGE_SIZE);
        const params = new Params();
        // Dates and long decimals are selected as text, so they come back exactly.
        const columns = info.fields
          .map((f) => {
            const exact = exactSelect(info.types.get(f.name)!);
            return exact ? `${exact.replace("{col}", ident(f.name))} AS ${ident(f.name)}` : ident(f.name);
          })
          .join(", ");
        const text =
          `SELECT ${columns} FROM ${qualified(database, schema, table)}` +
          whereClause(options.filters, info.fields, params) +
          orderClause(options.sort, info.keyFields, info.fields) +
          ` OFFSET ${offset} ROWS FETCH NEXT ${limit + 1} ROWS ONLY`;
        bind(r, params.values);
        const { recordset } = await r.query<Record<string, unknown>>(text);
        const records = recordset.slice(0, limit).map((row) => Object.fromEntries(info.fields.map((f) => [f.name, toJsonSafe(row[f.name], info.types.get(f.name)?.name)])));
        const page: Page = { records, fields: info.fields };
        if (recordset.length > limit) page.nextCursor = String(offset + limit);
        return page;
      },
      signal,
    );
  }

  async insert(target: ObjectRef, records: DataRecord[]): Promise<WriteResult> {
    const state = this.connected();
    this.assertWritable(state);
    if (records.length === 0) return { affected: 0 };
    const [database, schema, table] = splitTable(target);
    const info = await this.run(state, "write", () => this.tableInfo(state, target));
    assertColumns(new Set(records.flatMap((r) => Object.keys(r))), info.columns);
    const name = qualified(database, schema, table);
    const counts = await this.transaction(state, records.map((r) => insertStatement(name, info, r)));
    return { affected: counts.reduce((a, b) => a + b, 0) };
  }

  async update(target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult> {
    const state = this.connected();
    this.assertWritable(state);
    const [database, schema, table] = splitTable(target);
    return this.run(state, "write", async (r) => {
      const info = await this.tableInfo(state, target);
      assertColumns([...Object.keys(key), ...Object.keys(changes)], info.columns);
      const entries = Object.entries(changes);
      if (entries.length === 0) return { affected: 0 };
      const params = new Params();
      const set = entries.map(([field, value]) => `${ident(field)} = ${params.add(prepareValue(info.fields, field, value))}`).join(", ");
      const where = keyCondition(key, info.fields, params);
      bind(r, params.values);
      const result = await r.query(`UPDATE ${qualified(database, schema, table)} SET ${set} WHERE ${where}`);
      return { affected: sum(result.rowsAffected) };
    });
  }

  async delete(target: ObjectRef, keys: RecordKey[]): Promise<WriteResult> {
    const state = this.connected();
    this.assertWritable(state);
    if (keys.length === 0) return { affected: 0 };
    const [database, schema, table] = splitTable(target);
    const info = await this.run(state, "write", () => this.tableInfo(state, target));
    assertColumns(new Set(keys.flatMap((k) => Object.keys(k))), info.columns);
    const statements: { text: string; values: unknown[] }[] = [];
    for (let i = 0; i < keys.length; i += DELETE_BATCH) {
      const params = new Params();
      const where = keys
        .slice(i, i + DELETE_BATCH)
        .map((k) => `(${keyCondition(k, info.fields, params)})`)
        .join(" OR ");
      statements.push({ text: `DELETE FROM ${qualified(database, schema, table)} WHERE ${where}`, values: params.values });
    }
    const counts = await this.transaction(state, statements);
    return { affected: counts.reduce((a, b) => a + b, 0) };
  }

  /**
   * Runs every change in one transaction. An update or delete that matches no
   * row rolls everything back, as does any failing statement; the error names
   * the change that failed.
   */
  async applyChanges(target: ObjectRef, changes: ChangeSet): Promise<ChangeSetResult> {
    const state = this.connected();
    this.assertWritable(state);
    const [database, schema, table] = splitTable(target);
    const info = await this.run(state, "write", () => this.tableInfo(state, target));
    const list = changeStatements(qualified(database, schema, table), info, changes);
    const result: ChangeSetResult = { deleted: 0, updated: 0, inserted: 0 };
    await this.transaction(state, list, (i, affected) => {
      const st = list[i]!;
      if (affected === 0 && st.kind !== "insert") {
        throw new TesseraError("not-found", `Couldn't ${st.kind} ${st.subject}: it no longer exists. It may have been changed or deleted elsewhere; reload and try again.`);
      }
      result[st.kind === "delete" ? "deleted" : st.kind === "update" ? "updated" : "inserted"] += affected;
    }, (i, mapped) => {
      const st = list[i]!;
      return new TesseraError(mapped.code, `Couldn't ${st.kind} ${st.subject}: ${mapped.message}`, { ...(mapped.detail ? { detail: mapped.detail } : {}), cause: mapped });
    });
    return result;
  }

  async previewChanges(target: ObjectRef, changes: ChangeSet): Promise<string[]> {
    const state = this.connected();
    const [database, schema, table] = splitTable(target);
    const info = await this.run(state, "read", () => this.tableInfo(state, target));
    return ["BEGIN TRANSACTION;", ...changeStatements(qualified(database, schema, table), info, changes).map((st) => `${inlineSql(st.text, st.values)};`), "COMMIT;"];
  }

  analyzeQuery(text: string): StatementAnalysis[] {
    return analyzeSql(text, DIALECT);
  }

  /**
   * Runs T-SQL: each GO-separated batch in turn, with every result set and
   * row count in order. Cancelling sends SQL Server an attention, which stops
   * the batch.
   */
  async runQuery(text: string, operation?: OperationOptions): Promise<ResultSet> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    if (state.settings.readOnly && this.analyzeQuery(text).some((s) => s.kind === "write")) {
      throw new ReadOnlyConnectionError(state.config.name);
    }
    const started = performance.now();
    const ctx = context(state.settings, "query");
    let pool: sql.ConnectionPool;
    try {
      pool = await this.queryPool(state);
    } catch (err) {
      throw mapMssqlError(err, ctx);
    }
    const results: StatementResult[] = [];
    for (const batch of splitTsqlBatches(text)) {
      throwIfCancelled(signal);
      results.push(...(await runBatch(pool, batch, signal, ctx)));
    }
    return { results, durationMs: Math.round(performance.now() - started) };
  }

  /**
   * Streams rows on a pooled connection, pausing the request while batches
   * wait to be written. Stopping early sends SQL Server an attention, which
   * ends the statement.
   */
  async *stream(source: StreamSource, operation?: OperationOptions): AsyncGenerator<RecordBatch> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const ctx = context(state.settings, source.kind === "read" ? "read" : "query");
    const request = new sql.Request(state.pool);
    request.stream = true;
    request.arrayRowMode = true;
    let known: { fields: Map<string, FieldInfo>; types: Map<string, ColumnType> } | undefined;
    let text: string;
    if (source.kind === "read") {
      const [database, schema, table] = splitTable(source.target);
      const info = await this.run(state, "read", () => this.tableInfo(state, source.target), signal);
      assertColumns([...(source.filters ?? []), ...(source.sort ?? [])].map((x) => x.field), info.columns);
      const params = new Params();
      // Dates and long decimals are selected as text, so they come back exactly (as in read).
      const columns = info.fields
        .map((f) => {
          const exact = exactSelect(info.types.get(f.name)!);
          return exact ? `${exact.replace("{col}", ident(f.name))} AS ${ident(f.name)}` : ident(f.name);
        })
        .join(", ");
      // Rows come in the table's own order unless the grid sorts them: sorting a whole table just to export it is slow.
      text =
        `SELECT ${columns} FROM ${qualified(database, schema, table)}` +
        whereClause(source.filters, info.fields, params) +
        (source.sort?.length ? orderClause(source.sort, [], []) : "");
      bind(request, params.values);
      known = { fields: new Map(info.fields.map((f) => [f.name, f])), types: info.types };
    } else {
      text = source.text;
    }

    const queue: RecordBatch[] = [];
    let rows: DataRecord[] = [];
    let fields: FieldInfo[] = [];
    let names: string[] = [];
    let types: (string | undefined)[] = [];
    let sent = false;
    let done = false;
    let cancelled = false;
    const errors: unknown[] = [];
    let wake: (() => void) | undefined;
    const notify = () => {
      wake?.();
      wake = undefined;
    };
    const push = () => {
      queue.push({ fields, records: rows });
      sent = true;
      rows = [];
      // Two batches waiting is enough: stop reading until they're written.
      if (queue.length >= 2) request.pause();
      notify();
    };
    request.on("recordset", (columns: StreamColumn[]) => {
      names = resultNames(columns);
      types = columns.map((c, i) => known?.types.get(names[i]!)?.name ?? c.type?.declaration);
      fields = names.map((name, i) => known?.fields.get(name) ?? { name, type: columns[i]!.type?.declaration ?? "", nullable: true, isPrimaryKey: false });
    });
    request.on("row", (row: unknown[]) => {
      rows.push(Object.fromEntries(names.map((name, i) => [name, toJsonSafe(row[i], types[i])])));
      if (rows.length >= STREAM_BATCH) push();
    });
    request.on("error", (err: unknown) => errors.push(err));
    request.on("done", () => {
      // An empty result still says what its columns are.
      if (rows.length > 0 || !sent) push();
      done = true;
      notify();
    });
    const onAbort = () => {
      cancelled = true;
      request.cancel();
      notify();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (source.kind === "read") void request.query(text).catch(() => undefined);
    else request.batch(text);

    try {
      for (;;) {
        if (cancelled) throw new CancelledError();
        const next = queue.shift();
        if (next) {
          if (queue.length < 2) request.resume();
          yield next;
          continue;
        }
        if (done) break;
        await new Promise<void>((resolve) => (wake = resolve));
      }
      const failed = errors.find((e) => (e as { code?: string }).code !== "ECANCEL") ?? errors[0];
      if (failed) throw mapMssqlError(failed, ctx);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // Stopped early: end the statement, which returns its connection to the pool.
      if (!done) request.cancel();
    }
  }

  // --- internals ---

  private connected(): State {
    if (!this.state) throw new TesseraError("not-connected", "Not connected.");
    return this.state;
  }

  private assertWritable(state: State): void {
    if (state.settings.readOnly) throw new ReadOnlyConnectionError(state.config.name);
  }

  /** Runs `work` with a pooled request, mapping errors. With a signal, aborting cancels the request on the server. */
  private async run<T>(state: State, operation: ErrorContext["operation"], work: (r: sql.Request) => Promise<T>, signal?: AbortSignal): Promise<T> {
    throwIfCancelled(signal);
    const request = state.pool.request();
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      request.cancel();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await work(request);
      if (cancelled) throw new CancelledError();
      return result;
    } catch (err) {
      if (cancelled) throw new CancelledError();
      throw mapMssqlError(err, context(state.settings, operation));
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Runs statements in one transaction, in order; `check` sees each one's
   * row count and may throw to roll everything back. `wrap` rewrites a
   * failing statement's error (e.g. to name the change).
   */
  private async transaction(
    state: State,
    statements: { text: string; values: unknown[] }[],
    check?: (index: number, affected: number) => void,
    wrap?: (index: number, err: TesseraError) => TesseraError,
  ): Promise<number[]> {
    const ctx = context(state.settings, "write");
    const tx = new sql.Transaction(state.pool);
    try {
      await tx.begin();
    } catch (err) {
      throw mapMssqlError(err, ctx);
    }
    const counts: number[] = [];
    try {
      for (const [i, st] of statements.entries()) {
        let affected: number;
        try {
          const r = new sql.Request(tx);
          bind(r, st.values);
          affected = sum((await r.query(st.text)).rowsAffected);
        } catch (err) {
          const mapped = mapMssqlError(err, ctx);
          throw wrap && isTesseraError(mapped) ? wrap(i, mapped) : mapped;
        }
        check?.(i, affected);
        counts.push(affected);
      }
      await tx.commit();
      return counts;
    } catch (err) {
      await tx.rollback().catch(() => undefined);
      throw mapMssqlError(err, ctx);
    }
  }

  private queryPool(state: State): Promise<sql.ConnectionPool> {
    if (!state.queryPool) {
      // No request timeout: a query runs until it finishes or is cancelled.
      const pool = new sql.ConnectionPool(poolConfig(state.settings, state.secret, { max: 1, requestTimeout: 0 }));
      pool.on("error", () => undefined);
      const pending = pool.connect();
      pending.catch(() => {
        if (state.queryPool === pending) delete state.queryPool;
      });
      state.queryPool = pending;
    }
    return state.queryPool;
  }

  private async tableInfo(state: State, target: ObjectRef): Promise<TableInfo> {
    const [database, schema, table] = splitTable(target);
    const r = state.pool.request();
    r.input("name", `${ident(database)}.${ident(schema)}.${ident(table)}`);
    const { recordsets } = await r.query(
      `SELECT RTRIM(o.type) AS type, (SELECT SUM(p.rows) FROM ${ident(database)}.sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0, 1)) AS rows
       FROM ${ident(database)}.sys.objects o WHERE o.object_id = OBJECT_ID(@name) AND o.type IN ('U', 'V');
       SELECT c.name, t.name AS typeName, c.max_length AS maxLength, c.precision, c.scale, c.is_nullable AS nullable
       FROM ${ident(database)}.sys.columns c JOIN ${ident(database)}.sys.types t ON t.user_type_id = c.user_type_id
       WHERE c.object_id = OBJECT_ID(@name) ORDER BY c.column_id;
       SELECT c.name FROM ${ident(database)}.sys.indexes i
       JOIN ${ident(database)}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
       JOIN ${ident(database)}.sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
       WHERE i.object_id = OBJECT_ID(@name) AND i.is_primary_key = 1 ORDER BY ic.key_ordinal;`,
    );
    const sets = recordsets as unknown as Record<string, unknown>[][];
    const object = sets[0]?.[0];
    if (!object) throw new TesseraError("not-found", `"${database}.${schema}.${table}" doesn't exist.`);
    const keyFields = (sets[2] ?? []).map((row) => String(row["name"]));
    const keys = new Set(keyFields);
    const types = new Map<string, ColumnType>();
    const fields: FieldInfo[] = (sets[1] ?? []).map((row) => {
      const name = String(row["name"]);
      const type: ColumnType = { name: String(row["typeName"]), maxLength: Number(row["maxLength"]), precision: Number(row["precision"]), scale: Number(row["scale"]) };
      types.set(name, type);
      return { name, type: columnType(type), nullable: row["nullable"] === true, isPrimaryKey: keys.has(name) };
    });
    const isView = object["type"] === "V";
    const count = object["rows"] === null || object["rows"] === undefined ? undefined : Number(object["rows"]);
    return {
      kind: isView ? "view" : "table",
      fields,
      types,
      keyFields,
      columns: new Set(fields.map((f) => f.name)),
      ...(!isView && count !== undefined && Number.isFinite(count) ? { approximateCount: count } : {}),
    };
  }
}

const factory: AdapterFactory = {
  engine: "mssql",
  displayName: "SQL Server",
  capabilities,
  connectionFields,
  usesPassword: true,
  tunnelTarget,
  isLocal: (config) => localWhen(() => isLoopbackHost(parseSettings(config).host)),
  create: () => new MssqlAdapter(),
};
export default factory;

// --- helpers ---

function context(settings: MssqlSettings, operation: ErrorContext["operation"]): ErrorContext {
  return { operation, server: describeServer(settings), user: settings.user, database: settings.database };
}

function bind(request: sql.Request, values: readonly unknown[]): void {
  values.forEach((v, i) => request.input(`p${i}`, v));
}

function sum(values: readonly number[] | undefined): number {
  return (values ?? []).reduce((a, b) => a + b, 0);
}

function splitTable(target: ObjectRef): [database: string, schema: string, table: string] {
  const [database, schema, table, ...rest] = target.path;
  if (!database || !schema || !table || rest.length > 0 || (target.kind !== "table" && target.kind !== "view")) {
    throw new TesseraError("invalid-input", "Expected a table or view path: database, schema, table.");
  }
  return [database, schema, table];
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new TesseraError("invalid-input", "Invalid page cursor.");
  return offset;
}

interface StreamColumn {
  name: string;
  type?: { declaration?: string };
  nullable?: boolean;
}

/** A result's column names. They can repeat (`id` from two joined tables); all are kept, as id, id_2, …. */
function resultNames(columns: StreamColumn[]): string[] {
  const seen = new Map<string, number>();
  return columns.map((c) => {
    const base = c.name || "(no name)";
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}_${n}`;
  });
}

/**
 * One batch, streamed: each result set becomes a result (rows kept up to
 * MAX_QUERY_ROWS), and each statement that only changes rows becomes a
 * "rows affected" result. A result set's own row count follows it and isn't
 * repeated. Repeated column names become a, a_2, ….
 */
function runBatch(pool: sql.ConnectionPool, batch: string, signal: AbortSignal | undefined, ctx: ErrorContext): Promise<StatementResult[]> {
  return new Promise<StatementResult[]>((resolve, reject) => {
    const request = new sql.Request(pool);
    request.stream = true;
    request.arrayRowMode = true;
    const results: StatementResult[] = [];
    let current: { result: StatementResult; types: string[]; names: string[]; counted: boolean } | undefined;
    const errors: unknown[] = [];
    let cancelled = false;

    const onAbort = () => {
      cancelled = true;
      request.cancel();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    request.on("recordset", (columns: StreamColumn[]) => {
      const names = resultNames(columns);
      const types = columns.map((c) => c.type?.declaration ?? "");
      const result: StatementResult = { fields: names.map((name, i) => ({ name, type: types[i]!, nullable: true, isPrimaryKey: false })), records: [] };
      results.push(result);
      current = { result, types, names, counted: false };
    });
    request.on("row", (row: unknown[]) => {
      if (!current) return;
      if (current.result.records.length >= MAX_QUERY_ROWS) {
        current.result.truncated = true;
        return;
      }
      current.result.records.push(Object.fromEntries(current.names.map((name, i) => [name, toJsonSafe(row[i], current!.types[i])])));
    });
    request.on("rowsaffected", (count: number) => {
      if (current && !current.counted) current.counted = true;
      else results.push({ fields: [], records: [], affected: count });
    });
    request.on("error", (err: unknown) => errors.push(err));
    request.on("done", () => {
      signal?.removeEventListener("abort", onAbort);
      if (cancelled) return reject(new CancelledError());
      const failed = errors.find((e) => (e as { code?: string }).code !== "ECANCEL") ?? errors[0];
      if (failed) return reject(mapMssqlError(failed, ctx));
      resolve(results);
    });
    // A plain batch, not sp_executesql (which query() uses): temporary tables
    // and other session state then outlive the batch, as in SSMS.
    request.batch(batch);
  });
}
