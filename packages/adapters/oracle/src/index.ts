import oracledb from "oracledb";
import {
  createTableStatement,
  analyzeSql,
  CancelledError,
  groupForeignKeys,
  isTesseraError,
  ReadOnlyConnectionError,
  TesseraError,
  throwIfCancelled,
  allLoopback,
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
import { mapOracleError, type ErrorContext } from "./errors.js";
import { connectionFields, parseSettings, serverHosts, tunnelConnectString, tunnelTarget, walletFolder, type OracleSettings } from "./options.js";
import {
  assertColumns,
  binds,
  changeStatements,
  ident,
  inlineSql,
  insertStatement,
  keyCondition,
  orderClause,
  Params,
  qualified,
  updateStatement,
  whereClause,
  type ColumnsInfo,
} from "./sql.js";
import { columnType, exactSelect, toJsonSafe, type ColumnType } from "./values.js";

/** Largest page `read` returns, whatever the caller asks for. */
export const MAX_PAGE_SIZE = 1000;
/** Rows kept per result in `runQuery`; the rest are dropped and the result is marked truncated. */
export const MAX_QUERY_ROWS = 10_000;
/** Rows per batch from `stream`. */
const STREAM_BATCH = 1000;
/** Keys per DELETE statement. */
const DELETE_BATCH = 500;
/** Lines of DBMS_OUTPUT shown after a PL/SQL block. */
const MAX_OUTPUT_LINES = 10_000;
const DIALECT = { oracle: true };
/** How long a cancelled query editor call may take to stop before its session is closed. */
const CANCEL_GRACE_MS = 1500;

/**
 * Every session uses ISO formats, so dates read and written as text round
 * trip exactly, whatever the server's own NLS settings are.
 */
const SESSION_SETUP =
  "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' " +
  "NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM' NLS_NUMERIC_CHARACTERS = '.,'";

const capabilities: AdapterCapabilities = {
  model: "relational",
  queryLanguage: "sql",
  transactions: true,
  schemas: false,
  streaming: true,
  tableCreation: { types: { text: "VARCHAR2(4000)", integer: "NUMBER(19)", number: "NUMBER", boolean: "NUMBER(1)", date: "DATE", datetime: "TIMESTAMP" } },
};

interface TableInfo extends ColumnsInfo {
  kind: "table" | "view";
  /** Each column's Oracle type, by field name. */
  types: Map<string, ColumnType>;
  keyFields: string[];
  approximateCount?: number;
}

interface QuerySession {
  connection: oracledb.Connection;
  /** Set by SET TRANSACTION or SAVEPOINT: statements then wait for COMMIT or ROLLBACK instead of committing one by one. */
  inTransaction: boolean;
}

interface State {
  settings: OracleSettings;
  config: ConnectionConfig;
  attributes: oracledb.ConnectionAttributes;
  pool: oracledb.Pool;
  /** The query editor's own session, so its settings and transactions last across runs. */
  query?: Promise<QuerySession>;
}

/**
 * NUMBER and FLOAT come back as their exact decimal text (turned into
 * numbers by `toJsonSafe` when that's exact), CLOBs as text and BLOBs as
 * bytes, so no value needs a second round trip.
 */
function fetchTypeHandler(metadata: oracledb.Metadata<unknown>): oracledb.FetchTypeResponse | undefined {
  switch (metadata.dbType) {
    case oracledb.DB_TYPE_NUMBER:
    case oracledb.DB_TYPE_CLOB:
    case oracledb.DB_TYPE_NCLOB:
      return { type: oracledb.STRING };
    case oracledb.DB_TYPE_BLOB:
      return { type: oracledb.BUFFER };
    default:
      return undefined;
  }
}

/**
 * Oracle Database 12.1 and later, through node-oracledb's Thin mode (no
 * Oracle Client libraries). Object paths are `[schema, table]`.
 *
 * Oracle has no read-only sessions, so read-only connections are kept
 * read-only here (and in the app) by refusing statements that write.
 * Tables without a primary key are edited by ROWID.
 */
export class OracleAdapter implements DatabaseAdapter {
  readonly engine = "oracle" as const;
  readonly capabilities = capabilities;
  private state: State | undefined;

  async connect(config: ConnectionConfig, secret?: string, options?: ConnectOptions): Promise<void> {
    const settings = parseSettings(config);
    if (options?.via) settings.connectString = tunnelConnectString(settings, options.via);
    const ctx = context(settings, "connect");
    const wallet = settings.wallet ? await walletFolder(settings.wallet) : undefined;
    const attributes: oracledb.ConnectionAttributes = {
      connectString: settings.connectString,
      connectTimeout: 15,
      transportConnectTimeout: 15,
      ...(settings.user ? { user: settings.user } : {}),
      ...(secret !== undefined ? { password: secret } : {}),
      ...(settings.privilege ? { privilege: settings.privilege === "SYSDBA" ? oracledb.SYSDBA : oracledb.SYSOPER } : {}),
      ...(wallet ? { walletLocation: wallet, configDir: wallet } : {}),
    };
    let pool: oracledb.Pool | undefined;
    try {
      pool = await oracledb.createPool({
        ...attributes,
        poolMin: 0,
        poolMax: 4,
        poolIncrement: 1,
        poolTimeout: 60,
        sessionCallback: (connection, _tag, done) => {
          connection.execute(SESSION_SETUP).then(() => done(), done);
        },
      } as oracledb.PoolAttributes);
      // Creating a pool doesn't connect; this checks the settings and password.
      const connection = await pool.getConnection();
      await connection.close();
    } catch (err) {
      await pool?.close(0).catch(() => undefined);
      throw mapOracleError(err, ctx);
    }
    this.state = { settings, config, attributes, pool };
  }

  async disconnect(): Promise<void> {
    const state = this.state;
    this.state = undefined;
    if (!state) return;
    const query = state.query;
    delete state.query;
    await Promise.all([state.pool.close(0).catch(() => undefined), query?.then((q) => q.connection.close()).catch(() => undefined)]);
  }

  async ping(): Promise<void> {
    const state = this.connected();
    await this.run(state, "browse", (c) => c.ping());
  }

  async listNamespaces(parent?: ObjectRef): Promise<Namespace[]> {
    const state = this.connected();
    if (!parent) {
      return this.run(state, "browse", async (c) => {
        // The user's own schema first, then other users' schemas holding tables or views
        // this user can see; not the ones Oracle maintains (SYS, SYSTEM, MDSYS, …).
        const { rows = [] } = await c.execute<[string]>(
          `SELECT u.username FROM all_users u
           WHERE u.username = USER
              OR (u.oracle_maintained = 'N' AND EXISTS (SELECT 1 FROM all_objects o WHERE o.owner = u.username AND o.object_type IN ('TABLE', 'VIEW')))
           ORDER BY CASE WHEN u.username = USER THEN 0 ELSE 1 END, u.username`,
        );
        return rows.map(([name]) => ({ path: [name], kind: "schema" as const, hasChildren: true }));
      });
    }
    const [schema, ...rest] = parent.path;
    if (parent.kind === "schema" && schema && rest.length === 0) {
      return this.run(state, "browse", async (c) => {
        const { rows = [] } = await c.execute<[string, string]>(
          `SELECT table_name, 'table' FROM all_tables
           WHERE owner = :o AND nested = 'NO' AND secondary = 'N' AND (dropped IS NULL OR dropped = 'NO') AND (iot_type IS NULL OR iot_type = 'IOT')
           UNION ALL
           SELECT view_name, 'view' FROM all_views WHERE owner = :o
           ORDER BY 1`,
          { o: schema },
        );
        return rows.map(([name, kind]) => ({ path: [schema, name], kind: kind === "view" ? ("view" as const) : ("table" as const), hasChildren: false }));
      });
    }
    return [];
  }

  async createTable(parent: ObjectRef, name: string, columns: NewColumn[]): Promise<ObjectRef> {
    const state = this.connected();
    this.assertWritable(state);
    const [schema] = newTablePath(parent, 1, name, "a schema") as [string, string];
    const statement = createTableStatement(qualified(schema, name), columns, ident);
    await this.run(state, "write", (c) => c.execute(statement));
    return { path: [schema, name], kind: "table" };
  }

  async describe(target: ObjectRef): Promise<ObjectInfo> {
    const state = this.connected();
    const [schema, table] = splitTable(target);
    return this.run(state, "browse", async (c) => {
      const info = await tableInfo(c, target);
      const result: ObjectInfo = { ref: target, fields: info.fields, keyFields: info.keyFields };
      if (info.approximateCount !== undefined) result.approximateCount = info.approximateCount;
      if (info.kind === "view") return result;
      const { rows = [] } = await c.execute<[string, string, string, number]>(
        `SELECT i.index_name, i.uniqueness, ic.column_name,
                CASE WHEN EXISTS (SELECT 1 FROM all_constraints k WHERE k.owner = i.table_owner AND k.table_name = i.table_name
                                  AND k.constraint_type = 'P' AND k.index_name = i.index_name) THEN 1 ELSE 0 END
         FROM all_indexes i JOIN all_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name
         WHERE i.table_owner = :o AND i.table_name = :t AND i.index_type <> 'LOB'
         ORDER BY 4 DESC, i.index_name, ic.column_position`,
        { o: schema, t: table },
        { fetchTypeHandler },
      );
      const byName = new Map<string, IndexInfo>();
      for (const [name, uniqueness, col, primary] of rows) {
        let index = byName.get(name);
        if (!index) byName.set(name, (index = { name, fields: [], unique: uniqueness === "UNIQUE", primary: Number(primary) === 1 }));
        index.fields.push(col);
      }
      result.indexes = [...byName.values()];

      const keys = await c.execute<[string, string, string, string, string]>(
        `SELECT k.constraint_name, r.owner, r.table_name, kc.column_name, rc.column_name
         FROM all_constraints k
         JOIN all_constraints r ON r.owner = k.r_owner AND r.constraint_name = k.r_constraint_name
         JOIN all_cons_columns kc ON kc.owner = k.owner AND kc.constraint_name = k.constraint_name
         JOIN all_cons_columns rc ON rc.owner = r.owner AND rc.constraint_name = r.constraint_name AND rc.position = kc.position
         WHERE k.owner = :o AND k.table_name = :t AND k.constraint_type = 'R'
         ORDER BY k.constraint_name, kc.position`,
        { o: schema, t: table },
        { fetchTypeHandler },
      );
      result.foreignKeys = groupForeignKeys(
        (keys.rows ?? []).map(([name, owner, refTable, field, referenced]) => ({
          name,
          field,
          references: { path: [owner, refTable], kind: "table" },
          referencedField: referenced,
        })),
      );
      return result;
    });
  }

  async read(target: ObjectRef, options: ReadOptions, operation?: OperationOptions): Promise<Page> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const [schema, table] = splitTable(target);
    return this.run(
      state,
      "read",
      async (c) => {
        const info = await tableInfo(c, target);
        assertColumns([...(options.filters ?? []), ...(options.sort ?? [])].map((x) => x.field), info.columns);
        const offset = parseCursor(options.cursor);
        const limit = Math.min(Math.max(1, Math.floor(options.limit)), MAX_PAGE_SIZE);
        const params = new Params();
        // Dates are selected as text, so they come back exactly; the rowid as its text form.
        const columns = info.fields
          .map((f) => {
            if (f.name === info.rowid) return `ROWIDTOCHAR(ROWID) AS ${ident(f.name)}`;
            const exact = exactSelect(info.types.get(f.name)!.name);
            return exact ? `${exact.replace("{col}", ident(f.name))} AS ${ident(f.name)}` : ident(f.name);
          })
          .join(", ");
        const text =
          `SELECT ${columns} FROM ${qualified(schema, table)}` +
          whereClause(options.filters, info, params) +
          orderClause(options.sort, info.keyFields, info) +
          ` OFFSET ${offset} ROWS FETCH NEXT ${limit + 1} ROWS ONLY`;
        const { rows = [] } = await c.execute<unknown[]>(text, params.binds, { fetchTypeHandler });
        const records = rows.slice(0, limit).map((row) => Object.fromEntries(info.fields.map((f, i) => [f.name, toJsonSafe(row[i], info.types.get(f.name)?.name)])));
        const page: Page = { records, fields: info.fields };
        if (rows.length > limit) page.nextCursor = String(offset + limit);
        return page;
      },
      signal,
    );
  }

  async insert(target: ObjectRef, records: DataRecord[]): Promise<WriteResult> {
    const state = this.connected();
    this.assertWritable(state);
    if (records.length === 0) return { affected: 0 };
    const [schema, table] = splitTable(target);
    return this.transaction(state, async (c, execute) => {
      const info = await tableInfo(c, target);
      assertColumns(new Set(records.flatMap((r) => Object.keys(r))), info.columns);
      let affected = 0;
      for (const record of records) affected += await execute(insertStatement(qualified(schema, table), info, record));
      return { affected };
    });
  }

  async update(target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult> {
    const state = this.connected();
    this.assertWritable(state);
    const [schema, table] = splitTable(target);
    return this.transaction(state, async (c, execute) => {
      const info = await tableInfo(c, target);
      assertColumns([...Object.keys(key), ...Object.keys(changes)], info.columns);
      const statement = updateStatement(qualified(schema, table), info, key, changes);
      return { affected: statement ? await execute(statement) : 0 };
    });
  }

  async delete(target: ObjectRef, keys: RecordKey[]): Promise<WriteResult> {
    const state = this.connected();
    this.assertWritable(state);
    if (keys.length === 0) return { affected: 0 };
    const [schema, table] = splitTable(target);
    return this.transaction(state, async (c, execute) => {
      const info = await tableInfo(c, target);
      assertColumns(new Set(keys.flatMap((k) => Object.keys(k))), info.columns);
      let affected = 0;
      for (let i = 0; i < keys.length; i += DELETE_BATCH) {
        const params = new Params();
        const where = keys
          .slice(i, i + DELETE_BATCH)
          .map((k) => `(${keyCondition(k, info, params)})`)
          .join(" OR ");
        affected += await execute({ text: `DELETE FROM ${qualified(schema, table)} WHERE ${where}`, values: params.values });
      }
      return { affected };
    });
  }

  /**
   * Runs every change in one transaction. An update or delete that matches no
   * row rolls everything back, as does any failing statement; the error names
   * the change that failed.
   */
  async applyChanges(target: ObjectRef, changes: ChangeSet): Promise<ChangeSetResult> {
    const state = this.connected();
    this.assertWritable(state);
    const [schema, table] = splitTable(target);
    return this.transaction(state, async (c, execute) => {
      const info = await tableInfo(c, target);
      const list = changeStatements(qualified(schema, table), info, changes);
      const result: ChangeSetResult = { deleted: 0, updated: 0, inserted: 0 };
      for (const st of list) {
        let affected: number;
        try {
          affected = await execute(st);
        } catch (err) {
          if (!isTesseraError(err)) throw err;
          throw new TesseraError(err.code, `Couldn't ${st.kind} ${st.subject}: ${err.message}`, { ...(err.detail ? { detail: err.detail } : {}), cause: err });
        }
        if (affected === 0 && st.kind !== "insert") {
          throw new TesseraError("not-found", `Couldn't ${st.kind} ${st.subject}: it no longer exists. It may have been changed or deleted elsewhere; reload and try again.`);
        }
        result[st.kind === "delete" ? "deleted" : st.kind === "update" ? "updated" : "inserted"] += affected;
      }
      return result;
    });
  }

  async previewChanges(target: ObjectRef, changes: ChangeSet): Promise<string[]> {
    const state = this.connected();
    const [schema, table] = splitTable(target);
    const info = await this.run(state, "read", (c) => tableInfo(c, target));
    return [...changeStatements(qualified(schema, table), info, changes).map((st) => `${inlineSql(st.text, st.values)};`), "COMMIT;"];
  }

  analyzeQuery(text: string): StatementAnalysis[] {
    return analyzeSql(text, DIALECT);
  }

  /**
   * Runs SQL and PL/SQL, one statement at a time, with every result set
   * (including DBMS_SQL.RETURN_RESULT ones) and row count in order, and
   * any DBMS_OUTPUT a PL/SQL block printed. Each statement is committed as
   * it runs, as in the other engines, unless SET TRANSACTION or SAVEPOINT
   * started a transaction, which then lasts until COMMIT or ROLLBACK.
   * Cancelling interrupts the statement on the server.
   */
  async runQuery(text: string, operation?: OperationOptions): Promise<ResultSet> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const statements = this.analyzeQuery(text);
    if (state.settings.readOnly && statements.some((s) => s.kind === "write")) throw new ReadOnlyConnectionError(state.config.name);
    const started = performance.now();
    const ctx = context(state.settings, "query");
    let session: QuerySession;
    try {
      session = await this.querySession(state);
    } catch (err) {
      throw mapOracleError(err, ctx);
    }
    const connection = session.connection;
    let cancelled = false;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    let abandon: () => void = () => undefined;
    const abandoned = new Promise<never>((_, reject) => {
      abandon = () => reject(new CancelledError());
    });
    abandoned.catch(() => undefined);
    const onAbort = () => {
      cancelled = true;
      connection.break().catch(() => undefined);
      // Oracle only notices the interrupt between steps of its work, so a
      // PL/SQL call such as DBMS_SESSION.SLEEP runs on. Then the session is
      // closed instead (the next run opens a new one) and the run stops at once.
      giveUp = setTimeout(() => {
        this.dropQuerySession(state, true);
        abandon();
      }, CANCEL_GRACE_MS);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const results: StatementResult[] = [];
    const work = (async () => {
      for (const statement of statements) {
        throwIfCancelled(signal);
        results.push(...(await runStatement(session, statement)));
      }
    })();
    work.catch(() => undefined);
    try {
      await Promise.race([work, abandoned]);
    } catch (err) {
      if (cancelled) throw new CancelledError();
      const mapped = mapOracleError(err, ctx);
      // A lost session is replaced on the next run.
      if (isTesseraError(mapped) && mapped.code === "unreachable") this.dropQuerySession(state, false);
      throw mapped;
    } finally {
      clearTimeout(giveUp);
      signal?.removeEventListener("abort", onAbort);
    }
    if (cancelled) throw new CancelledError();
    return { results, durationMs: Math.round(performance.now() - started) };
  }

  /**
   * Reads a result set a batch at a time on a pooled connection. Stopping
   * early closes the result set, which ends the statement.
   */
  async *stream(source: StreamSource, operation?: OperationOptions): AsyncGenerator<RecordBatch> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const ctx = context(state.settings, source.kind === "read" ? "read" : "query");
    let connection: oracledb.Connection;
    try {
      connection = await state.pool.getConnection();
    } catch (err) {
      throw mapOracleError(err, ctx);
    }
    connection.callTimeout = 60_000;
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      connection.break().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let rs: oracledb.ResultSet<unknown[]> | undefined;
    try {
      let text: string;
      let binds: oracledb.BindParameters = [];
      let known: TableInfo | undefined;
      if (source.kind === "read") {
        const [schema, table] = splitTable(source.target);
        const info = await tableInfo(connection, source.target);
        assertColumns([...(source.filters ?? []), ...(source.sort ?? [])].map((x) => x.field), info.columns);
        const params = new Params();
        // The table's own columns: ROWID only locates rows for editing. Dates are selected as text, so they come back exactly.
        const columns = info.fields
          .filter((f) => f.name !== info.rowid)
          .map((f) => {
            const exact = exactSelect(info.types.get(f.name)!.name);
            return exact ? `${exact.replace("{col}", ident(f.name))} AS ${ident(f.name)}` : ident(f.name);
          })
          .join(", ");
        // Rows come in the table's own order unless the grid sorts them: sorting a whole table just to export it is slow.
        text = `SELECT ${columns} FROM ${qualified(schema, table)}` + whereClause(source.filters, info, params) + (source.sort?.length ? orderClause(source.sort, [], info) : "");
        binds = params.binds;
        known = info;
      } else {
        // As the query editor runs it: without the statement's closing semicolon.
        text = this.analyzeQuery(source.text)[0]?.text ?? source.text;
      }
      const result = await connection.execute<unknown[]>(text, binds, { resultSet: true, outFormat: oracledb.OUT_FORMAT_ARRAY, fetchTypeHandler });
      rs = result.resultSet;
      if (!rs) throw new TesseraError("invalid-input", "This statement doesn't return rows, so there is nothing to export.");
      const meta = rs.metaData;
      const names = uniqueNames(meta.map((m) => m.name));
      const types = meta.map((m, i) => known?.types.get(names[i]!)?.name ?? m.dbTypeName ?? "");
      const fields: FieldInfo[] = meta.map(
        (m, i) => known?.fields.find((f) => f.name === names[i]) ?? { name: names[i]!, type: m.dbTypeName ?? "", nullable: m.nullable ?? true, isPrimaryKey: false },
      );
      for (let first = true; ; first = false) {
        const rows = await rs.getRows(STREAM_BATCH);
        if (cancelled) throw new CancelledError();
        // An empty result still says what its columns are.
        if (rows.length === 0 && !first) break;
        yield { fields, records: rows.map((row) => Object.fromEntries(names.map((name, i) => [name, toJsonSafe(row[i], types[i])]))) };
        if (rows.length < STREAM_BATCH) break;
      }
    } catch (err) {
      if (cancelled) throw new CancelledError();
      throw mapOracleError(err, ctx);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await rs?.close().catch(() => undefined);
      await connection.close().catch(() => undefined);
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

  /** Runs `work` on a pooled connection, mapping errors. With a signal, aborting interrupts the call on the server. */
  private async run<T>(state: State, operation: ErrorContext["operation"], work: (c: oracledb.Connection) => Promise<T>, signal?: AbortSignal): Promise<T> {
    throwIfCancelled(signal);
    const ctx = context(state.settings, operation);
    let connection: oracledb.Connection;
    try {
      connection = await state.pool.getConnection();
    } catch (err) {
      throw mapOracleError(err, ctx);
    }
    connection.callTimeout = 60_000;
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      connection.break().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await work(connection);
      if (cancelled) throw new CancelledError();
      return result;
    } catch (err) {
      if (cancelled) throw new CancelledError();
      throw mapOracleError(err, ctx);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await connection.close().catch(() => undefined);
    }
  }

  /**
   * Runs `work` in one transaction on a pooled connection: committed when it
   * returns, rolled back when it throws. `execute` runs one statement and
   * returns its row count, with errors already mapped.
   */
  private transaction<T>(
    state: State,
    work: (c: oracledb.Connection, execute: (st: { text: string; values: unknown[] }) => Promise<number>) => Promise<T>,
  ): Promise<T> {
    const ctx = context(state.settings, "write");
    return this.run(state, "write", async (c) => {
      const execute = async (st: { text: string; values: unknown[] }) => {
        try {
          return (await c.execute(st.text, binds(st.values), { autoCommit: false })).rowsAffected ?? 0;
        } catch (err) {
          throw mapOracleError(err, ctx);
        }
      };
      try {
        const result = await work(c, execute);
        await c.commit();
        return result;
      } catch (err) {
        await c.rollback().catch(() => undefined);
        throw err;
      }
    });
  }

  /**
   * Forgets the query editor's session, so the next run opens a new one.
   * `now`: close its socket at once, even in the middle of a call.
   */
  private dropQuerySession(state: State, now: boolean): void {
    const query = state.query;
    if (!query) return;
    delete state.query;
    query
      .then(({ connection }) => {
        if (now) closeSocket(connection);
        return connection.close();
      })
      .catch(() => undefined);
  }

  private querySession(state: State): Promise<QuerySession> {
    if (!state.query) {
      const pending = (async () => {
        const connection = await oracledb.getConnection(state.attributes);
        try {
          await connection.execute(SESSION_SETUP);
          await connection.execute("BEGIN DBMS_OUTPUT.ENABLE(NULL); END;");
        } catch (err) {
          await connection.close().catch(() => undefined);
          throw err;
        }
        return { connection, inTransaction: false };
      })();
      pending.catch(() => {
        if (state.query === pending) delete state.query;
      });
      state.query = pending;
    }
    return state.query;
  }
}

const factory: AdapterFactory = {
  engine: "oracle",
  displayName: "Oracle",
  capabilities,
  connectionFields,
  usesPassword: true,
  tunnelTarget,
  isLocal: (config) => localWhen(() => allLoopback(serverHosts(parseSettings(config)))),
  create: () => new OracleAdapter(),
};
export default factory;

// --- helpers ---

function context(settings: OracleSettings, operation: ErrorContext["operation"]): ErrorContext {
  return { operation, server: settings.display, user: settings.user };
}

function splitTable(target: ObjectRef): [schema: string, table: string] {
  const [schema, table, ...rest] = target.path;
  if (!schema || !table || rest.length > 0 || (target.kind !== "table" && target.kind !== "view")) {
    throw new TesseraError("invalid-input", "Expected a table or view path: schema, table.");
  }
  return [schema, table];
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new TesseraError("invalid-input", "Invalid page cursor.");
  return offset;
}

const DDL = new Set(["CREATE", "ALTER", "DROP", "TRUNCATE", "GRANT", "REVOKE", "RENAME", "COMMENT", "AUDIT", "NOAUDIT", "PURGE", "FLASHBACK", "ANALYZE"]);

/** A table or view's columns and key, from the data dictionary. Throws `not-found` when it doesn't exist. */
async function tableInfo(c: oracledb.Connection, target: ObjectRef): Promise<TableInfo> {
  const [schema, table] = splitTable(target);
  const names = { o: schema, t: table };
  const { rows: objects = [] } = await c.execute<[string, string | null]>(
    `SELECT 'table', num_rows FROM all_tables WHERE owner = :o AND table_name = :t
     UNION ALL SELECT 'view', NULL FROM all_views WHERE owner = :o AND view_name = :t`,
    names,
    { fetchTypeHandler },
  );
  const object = objects[0];
  if (!object) throw new TesseraError("not-found", `"${schema}.${table}" doesn't exist, or you can't see it.`);
  const { rows: columns = [] } = await c.execute<[string, string, string, string, string | null, string | null, string | null, string]>(
    `SELECT column_name, data_type, char_length, data_length, char_used, data_precision, data_scale, nullable
     FROM all_tab_cols WHERE owner = :o AND table_name = :t AND hidden_column = 'NO' ORDER BY column_id`,
    names,
    { fetchTypeHandler },
  );
  const { rows: keys = [] } = await c.execute<[string]>(
    `SELECT cc.column_name FROM all_constraints k
     JOIN all_cons_columns cc ON cc.owner = k.owner AND cc.constraint_name = k.constraint_name AND cc.table_name = k.table_name
     WHERE k.owner = :o AND k.table_name = :t AND k.constraint_type = 'P' ORDER BY cc.position`,
    names,
  );
  const keyFields = keys.map(([name]) => name);
  const keySet = new Set(keyFields);
  const types = new Map<string, ColumnType>();
  const num = (v: string | null) => (v === null ? null : Number(v));
  const fields: FieldInfo[] = columns.map(([name, dataType, charLength, dataLength, charUsed, precision, scale, nullable]) => {
    const isChar = charUsed === "B" || charUsed === "C";
    const type: ColumnType = { name: dataType, length: Number(isChar ? charLength : dataLength), charUsed, precision: num(precision), scale: num(scale) };
    types.set(name, type);
    return { name, type: columnType(type), nullable: nullable === "Y", isPrimaryKey: keySet.has(name) };
  });
  const isView = object[0] === "view";
  const info: TableInfo = { kind: isView ? "view" : "table", fields, types, keyFields, columns: new Set(fields.map((f) => f.name)) };
  if (!isView && object[1] !== null) info.approximateCount = Number(object[1]);
  // No primary key: rows are found by ROWID, shown as a read-only first column.
  if (!isView && keyFields.length === 0 && !info.columns.has("ROWID")) {
    info.rowid = "ROWID";
    info.keyFields = ["ROWID"];
    info.fields = [{ name: "ROWID", type: "ROWID", nullable: false, isPrimaryKey: true }, ...fields];
    types.set("ROWID", { name: "ROWID", length: 18, charUsed: null, precision: null, scale: null });
    (info.columns as Set<string>).add("ROWID");
  }
  return info;
}

/** Unique column names: repeated ones become a, a_2, …. */
function uniqueNames(names: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((base) => {
    const name = base || "(no name)";
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return n === 1 ? name : `${name}_${n}`;
  });
}

/** Up to MAX_QUERY_ROWS rows of a result set, which is then closed. */
async function readResultSet(rs: oracledb.ResultSet<unknown[]>): Promise<StatementResult> {
  try {
    const meta = rs.metaData;
    const names = uniqueNames(meta.map((m) => m.name));
    const types = meta.map((m) => m.dbTypeName ?? "");
    const rows = await rs.getRows(MAX_QUERY_ROWS + 1);
    const result: StatementResult = {
      fields: meta.map((m, i) => ({ name: names[i]!, type: m.dbTypeName ?? "", nullable: m.nullable ?? true, isPrimaryKey: false })),
      records: rows.slice(0, MAX_QUERY_ROWS).map((row) => Object.fromEntries(names.map((name, i) => [name, toJsonSafe(row[i], types[i])]))),
    };
    if (rows.length > MAX_QUERY_ROWS) result.truncated = true;
    return result;
  } finally {
    await rs.close().catch(() => undefined);
  }
}

/** One statement in the query editor's session, as results. */
async function runStatement(session: QuerySession, statement: StatementAnalysis): Promise<StatementResult[]> {
  const { connection } = session;
  const command = statement.command;
  const plsql = /;\s*$/.test(statement.text) && (command === "BEGIN" || command === "DECLARE" || command === "CREATE");
  const starts = command === "SAVEPOINT" || (command === "SET" && /^SET\s+TRANSACTION\b/i.test(statement.text));
  const wasInTransaction = session.inTransaction;
  if (starts) session.inTransaction = true;
  let result: oracledb.Result<unknown[]>;
  try {
    result = await connection.execute<unknown[]>(statement.text, [], {
      resultSet: true,
      outFormat: oracledb.OUT_FORMAT_ARRAY,
      fetchTypeHandler,
      autoCommit: !session.inTransaction,
    });
  } catch (err) {
    session.inTransaction = wasInTransaction;
    throw err;
  }
  // COMMIT, ROLLBACK (not to a savepoint) and DDL, which commits, end the transaction.
  if (command === "COMMIT" || (command === "ROLLBACK" && !/\bTO\b/i.test(statement.text)) || DDL.has(command)) session.inTransaction = false;

  const results: StatementResult[] = [];
  if (result.resultSet) results.push(await readResultSet(result.resultSet));
  for (const implicit of (result.implicitResults ?? []) as unknown[]) {
    if (implicit && typeof (implicit as oracledb.ResultSet<unknown[]>).getRows === "function") results.push(await readResultSet(implicit as oracledb.ResultSet<unknown[]>));
  }
  if (!result.resultSet && result.rowsAffected !== undefined && !plsql && !DDL.has(command)) results.push({ fields: [], records: [], affected: result.rowsAffected });
  if (plsql || command === "CALL" || command === "EXEC" || command === "EXECUTE") {
    const output = await dbmsOutput(connection);
    if (output.length) {
      results.push({
        fields: [{ name: "DBMS_OUTPUT", type: "VARCHAR2", nullable: true, isPrimaryKey: false }],
        records: output.map((line) => ({ DBMS_OUTPUT: line })),
      });
    }
  }
  return results;
}

/**
 * Closes a Thin mode connection's socket at once. node-oracledb has no
 * public way to do this while a call is running (close() waits for it), so
 * this reaches into its internals, and does nothing if they change.
 */
function closeSocket(connection: oracledb.Connection): void {
  const nscon = (connection as unknown as { _impl?: { nscon?: { disconnect?: (type?: number) => void } } })._impl?.nscon;
  try {
    nscon?.disconnect?.(0x40); // NSFIMM: immediate close
  } catch {
    // Already closed.
  }
}

/** Lines printed with DBMS_OUTPUT since the last call, read in one round trip. */
async function dbmsOutput(connection: oracledb.Connection): Promise<string[]> {
  const result = await connection.execute<{ out: oracledb.Lob | null }>(
    `DECLARE line VARCHAR2(32767); status INTEGER := 0; buf CLOB; n PLS_INTEGER := 0;
     BEGIN
       LOOP
         DBMS_OUTPUT.GET_LINE(line, status);
         EXIT WHEN status <> 0 OR n >= ${MAX_OUTPUT_LINES};
         buf := buf || line || CHR(10);
         n := n + 1;
       END LOOP;
       :out := buf;
     END;`,
    { out: { dir: oracledb.BIND_OUT, type: oracledb.DB_TYPE_CLOB } },
  );
  const lob = result.outBinds?.out;
  if (!lob) return [];
  const text = String(await lob.getData());
  lob.destroy();
  return text.replace(/\n$/, "").split("\n");
}
