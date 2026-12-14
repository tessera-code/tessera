import type { Connection as CoreConnection } from "mysql2";
import mysql, { type Connection, type FieldPacket, type Pool, type PoolConnection, type ResultSetHeader } from "mysql2/promise";
import {
  createTableStatement,
  analyzeSql,
  CancelledError,
  groupForeignKeys,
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
  type ForeignKeyInfo,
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
import { mapMysqlError, type ErrorContext } from "./errors.js";
import { connectionConfig, connectionFields, describeServer, parseSettings, type MysqlSettings } from "./options.js";
import {
  assertColumns,
  changeStatements,
  ident,
  inlineSql,
  keyCondition,
  orderClause,
  prepareValue,
  qualified,
  whereClause,
} from "./sql.js";
import { toJsonSafe, typeName } from "./values.js";

/** Largest page `read` returns, whatever the caller asks for. */
export const MAX_PAGE_SIZE = 1000;
/** Rows kept per statement in `runQuery`; the rest are dropped and the result is marked truncated. */
export const MAX_QUERY_ROWS = 10_000;
/** Rows per batch from `stream`. */
const STREAM_BATCH = 1000;
/** Keys per DELETE statement. */
const DELETE_BATCH = 500;
/** Databases every server has, hidden from the tree. */
const SYSTEM_DATABASES = new Set(["information_schema", "performance_schema", "mysql", "sys"]);

const capabilities: AdapterCapabilities = {
  model: "relational",
  queryLanguage: "sql",
  transactions: true,
  schemas: false,
  streaming: true,
  tableCreation: { types: { text: "text", integer: "bigint", number: "double", boolean: "boolean", date: "date", datetime: "datetime" } },
};

type Queryable = Pool | PoolConnection | Connection;

interface TableInfo {
  kind: "table" | "view";
  fields: FieldInfo[];
  keyFields: string[];
  columns: Set<string>;
  approximateCount?: number;
}

interface State {
  settings: MysqlSettings;
  secret: string | undefined;
  pool: Pool;
  /** The query editor's own connection, kept open so transactions and session variables last across runs. */
  queryConnection?: Promise<Connection>;
}

/**
 * MySQL and MariaDB. Object paths are `[database, table]`; every database on
 * the server is reachable through one connection.
 *
 * Connection options: `host`, `port` (3306), `database` (optional), `user`
 * ("root"), `sslMode` (see `MysqlSettings`).
 */
export class MysqlAdapter implements DatabaseAdapter {
  readonly engine = "mysql" as const;
  readonly capabilities = capabilities;
  private state: State | undefined;

  async connect(config: ConnectionConfig, secret?: string, options?: ConnectOptions): Promise<void> {
    const settings = { ...parseSettings(config), ...(options?.via ? { via: options.via } : {}) };
    const pool = mysql.createPool({ ...connectionConfig(settings, secret), connectionLimit: 4, maxIdle: 2, idleTimeout: 60_000 });
    const state: State = { settings, secret, pool };
    try {
      await pool.query("SELECT 1");
    } catch (err) {
      await pool.end().catch(() => undefined);
      throw mapMysqlError(err, this.context(state, "connect"));
    }
    this.state = state;
  }

  async disconnect(): Promise<void> {
    const state = this.state;
    this.state = undefined;
    if (!state) return;
    const query = state.queryConnection;
    delete state.queryConnection;
    await Promise.all([state.pool.end().catch(() => undefined), query?.then((c) => c.end()).catch(() => undefined)]);
  }

  async ping(): Promise<void> {
    const state = this.connected();
    await this.run(state, "browse", (q) => q.query("SELECT 1"));
  }

  async listNamespaces(parent?: ObjectRef): Promise<Namespace[]> {
    const state = this.connected();
    if (!parent) {
      return this.run(state, "browse", async (q) => {
        const [rows] = await q.query("SHOW DATABASES");
        const names = (rows as Record<string, unknown>[]).map((r) => text(Object.values(r)[0])).filter((n) => !SYSTEM_DATABASES.has(n.toLowerCase()));
        return names.sort().map((name) => ({ path: [name], kind: "database" as const, hasChildren: true }));
      });
    }
    const [database, ...rest] = parent.path;
    if (parent.kind !== "database" || !database || rest.length > 0) return [];
    return this.run(state, "browse", async (q) => {
      const [rows] = await q.query(
        "SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
        [database],
      );
      return (rows as { name: unknown; type: unknown }[]).map((r) => ({
        path: [database, text(r.name)],
        kind: text(r.type) === "VIEW" ? ("view" as const) : ("table" as const),
        hasChildren: false,
      }));
    });
  }

  async createTable(parent: ObjectRef, name: string, columns: NewColumn[]): Promise<ObjectRef> {
    const state = this.connected();
    const [database] = newTablePath(parent, 1, name, "a database") as [string, string];
    const statement = createTableStatement(qualified(database, name), columns, ident);
    await this.run(state, "write", (q) => q.query(statement));
    return { path: [database, name], kind: "table" };
  }

  async describe(target: ObjectRef): Promise<ObjectInfo> {
    const state = this.connected();
    const [database, table] = splitTable(target);
    return this.run(state, "browse", async (q) => {
      const info = await tableInfo(q, target);
      const indexes: IndexInfo[] = [];
      if (info.kind === "table") {
        const [rows] = await q.query(`SHOW INDEX FROM ${qualified(database, table)}`);
        const byName = new Map<string, IndexInfo>();
        for (const r of rows as Record<string, unknown>[]) {
          const name = text(r["Key_name"]);
          let index = byName.get(name);
          if (!index) {
            index = { name, fields: [], unique: Number(r["Non_unique"]) === 0, primary: name === "PRIMARY" };
            byName.set(name, index);
            indexes.push(index);
          }
          // Functional indexes (MySQL 8) have an expression instead of a column.
          index.fields.push(text(r["Column_name"] ?? r["Expression"]));
        }
        indexes.sort((a, b) => Number(b.primary) - Number(a.primary));
      }
      let foreignKeys: ForeignKeyInfo[] = [];
      if (info.kind === "table") {
        const [rows] = await q.query(
          `SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS field, REFERENCED_TABLE_SCHEMA AS ref_schema,
                  REFERENCED_TABLE_NAME AS ref_table, REFERENCED_COLUMN_NAME AS referenced
           FROM information_schema.KEY_COLUMN_USAGE
           WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL
           ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`,
          [database, table],
        );
        foreignKeys = groupForeignKeys(
          (rows as Record<string, unknown>[]).map((r) => ({
            name: text(r["name"]),
            field: text(r["field"]),
            references: { path: [text(r["ref_schema"]), text(r["ref_table"])], kind: "table" },
            referencedField: text(r["referenced"]),
          })),
        );
      }
      return {
        ref: target,
        fields: info.fields,
        keyFields: info.keyFields,
        ...(info.approximateCount === undefined ? {} : { approximateCount: info.approximateCount }),
        ...(info.kind === "table" ? { indexes, foreignKeys } : {}),
      };
    });
  }

  async read(target: ObjectRef, options: ReadOptions, operation?: OperationOptions): Promise<Page> {
    const state = this.connected();
    const [database, table] = splitTable(target);
    return this.run(
      state,
      "read",
      async (q) => {
        const info = await tableInfo(q, target);
        assertColumns([...(options.filters ?? []), ...(options.sort ?? [])].map((x) => x.field), info.columns);
        const offset = parseCursor(options.cursor);
        const limit = Math.min(Math.max(1, Math.floor(options.limit)), MAX_PAGE_SIZE);
        const values: unknown[] = [];
        const sql =
          `SELECT * FROM ${qualified(database, table)}` +
          whereClause(options.filters, values) +
          orderClause(options.sort, info.keyFields, info.fields.map((f) => f.name)) +
          ` LIMIT ${limit + 1} OFFSET ${offset}`;
        const [rows] = await q.query(sql, values);
        const list = rows as Record<string, unknown>[];
        const page: Page = { records: list.slice(0, limit).map((r) => toJsonSafe(r) as DataRecord), fields: info.fields };
        if (list.length > limit) page.nextCursor = String(offset + limit);
        return page;
      },
      operation?.signal,
    );
  }

  async insert(target: ObjectRef, records: DataRecord[]): Promise<WriteResult> {
    const state = this.connected();
    const [database, table] = splitTable(target);
    return this.run(state, "write", async (q) => {
      if (records.length === 0) return { affected: 0 };
      const info = await tableInfo(q, target);
      const used = new Set(records.flatMap((r) => Object.keys(r)));
      assertColumns(used, info.columns);
      const columns = info.fields.map((f) => f.name).filter((c) => used.has(c));
      const values: unknown[] = [];
      const rows = records.map((r) =>
        columns.length === 0
          ? "()"
          : `(${columns
              .map((c) => {
                if (!Object.hasOwn(r, c)) return "DEFAULT";
                values.push(prepareValue(info.fields, c, r[c]));
                return "?";
              })
              .join(", ")})`,
      );
      const sql = `INSERT INTO ${qualified(database, table)} (${columns.map(ident).join(", ")}) VALUES ${rows.join(", ")}`;
      const [result] = await q.query(sql, values);
      return { affected: (result as ResultSetHeader).affectedRows };
    });
  }

  async update(target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult> {
    const state = this.connected();
    const [database, table] = splitTable(target);
    return this.run(state, "write", async (q) => {
      const info = await tableInfo(q, target);
      assertColumns([...Object.keys(key), ...Object.keys(changes)], info.columns);
      const entries = Object.entries(changes);
      if (entries.length === 0) return { affected: 0 };
      const values: unknown[] = [];
      const set = entries
        .map(([field, value]) => {
          values.push(prepareValue(info.fields, field, value));
          return `${ident(field)} = ?`;
        })
        .join(", ");
      const where = keyCondition(key, values);
      const [result] = await q.query(`UPDATE ${qualified(database, table)} SET ${set} WHERE ${where}`, values);
      return { affected: (result as ResultSetHeader).affectedRows };
    });
  }

  async delete(target: ObjectRef, keys: RecordKey[]): Promise<WriteResult> {
    const state = this.connected();
    const [database, table] = splitTable(target);
    return this.run(state, "write", async (q) => {
      const info = await tableInfo(q, target);
      assertColumns(new Set(keys.flatMap((k) => Object.keys(k))), info.columns);
      return inTransaction(q, async () => {
        let deleted = 0;
        for (let i = 0; i < keys.length; i += DELETE_BATCH) {
          const values: unknown[] = [];
          const where = keys
            .slice(i, i + DELETE_BATCH)
            .map((k) => `(${keyCondition(k, values)})`)
            .join(" OR ");
          const [result] = await q.query(`DELETE FROM ${qualified(database, table)} WHERE ${where}`, values);
          deleted += (result as ResultSetHeader).affectedRows;
        }
        return { affected: deleted };
      });
    });
  }

  /**
   * Runs every change in one transaction. An update or delete that matches no
   * row rolls everything back, as does any failing statement; the error names
   * the change that failed.
   */
  async applyChanges(target: ObjectRef, changes: ChangeSet): Promise<ChangeSetResult> {
    const state = this.connected();
    const [database, table] = splitTable(target);
    const ctx = this.context(state, "write");
    return this.run(state, "write", async (q) => {
      const info = await tableInfo(q, target);
      const statements = changeStatements(database, table, info, changes);
      return inTransaction(q, async () => {
        const result: ChangeSetResult = { deleted: 0, updated: 0, inserted: 0 };
        for (const st of statements) {
          let affected: number;
          try {
            const [res] = await q.query(st.text, st.values);
            affected = (res as ResultSetHeader).affectedRows;
          } catch (err) {
            const mapped = mapMysqlError(err, ctx);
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

  async previewChanges(target: ObjectRef, changes: ChangeSet): Promise<string[]> {
    const state = this.connected();
    const [database, table] = splitTable(target);
    return this.run(state, "read", async (q) => {
      const info = await tableInfo(q, target);
      return ["START TRANSACTION;", ...changeStatements(database, table, info, changes).map((st) => `${inlineSql(st.text, st.values)};`), "COMMIT;"];
    });
  }

  analyzeQuery(text: string): StatementAnalysis[] {
    return analyzeSql(text, { mysql: true, backticks: true });
  }

  async runQuery(text: string, operation?: OperationOptions): Promise<ResultSet> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const ctx = this.context(state, "query");
    const started = performance.now();

    let connection: Connection;
    try {
      connection = await this.queryConnection(state);
    } catch (err) {
      throw mapMysqlError(err, ctx);
    }
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      void killQuery(state, connection.threadId);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const [raw, fields] = await connection.query({ sql: text, rowsAsArray: true });
      // KILL QUERY makes some statements (e.g. SLEEP) return early instead of failing.
      if (cancelled) throw new CancelledError();
      return { results: statementResults(raw, fields), durationMs: Math.round(performance.now() - started) };
    } catch (err) {
      if (cancelled) throw new CancelledError();
      throw mapMysqlError(err, ctx);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Streams rows on a pooled connection; mysql2 stops reading from the
   * socket while a batch is being written. Stopping early closes that
   * connection, which ends the statement on the server.
   */
  async *stream(source: StreamSource, operation?: OperationOptions): AsyncGenerator<RecordBatch> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const ctx = this.context(state, source.kind === "read" ? "read" : "query");
    let connection: PoolConnection;
    try {
      connection = await state.pool.getConnection();
      if (state.settings.readOnly) await connection.query("SET SESSION TRANSACTION READ ONLY");
    } catch (err) {
      throw mapMysqlError(err, ctx);
    }
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      void killQuery(state, connection.threadId);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let finished = false;
    try {
      let sql: string;
      const values: unknown[] = [];
      let known: Map<string, FieldInfo> | undefined;
      if (source.kind === "read") {
        const [database, table] = splitTable(source.target);
        const info = await tableInfo(connection, source.target);
        assertColumns([...(source.filters ?? []), ...(source.sort ?? [])].map((x) => x.field), info.columns);
        // Rows come in the table's own order unless the grid sorts them: sorting a whole table just to export it is slow.
        sql = `SELECT * FROM ${qualified(database, table)}` + whereClause(source.filters, values) + (source.sort?.length ? orderClause(source.sort, [], []) : "");
        known = new Map(info.fields.map((f) => [f.name, f]));
      } else {
        sql = source.text;
      }
      // The promise wrapper's typings miss the callback connection underneath, which is what streams.
      const core = (connection as unknown as { connection: CoreConnection }).connection;
      const query = core.query({ sql, values, rowsAsArray: true });
      let fields: FieldInfo[] = [];
      query.on("fields", (defs: FieldPacket[]) => {
        fields = resultFields(defs).map((f) => known?.get(f.name) ?? f);
      });
      const batch = (rows: unknown[][]): RecordBatch => {
        const names = fields.map((f) => f.name);
        return { fields, records: rows.map((row) => Object.fromEntries(names.map((name, i) => [name, toJsonSafe(row[i])]))) };
      };
      let rows: unknown[][] = [];
      let sent = false;
      for await (const row of query.stream({ highWaterMark: STREAM_BATCH })) {
        rows.push(row as unknown[]);
        if (rows.length < STREAM_BATCH) continue;
        if (cancelled) throw new CancelledError();
        yield batch(rows);
        sent = true;
        rows = [];
      }
      if (cancelled) throw new CancelledError();
      // An empty result still says what its columns are.
      if (rows.length > 0 || !sent) yield batch(rows);
      finished = true;
    } catch (err) {
      if (cancelled) throw new CancelledError();
      throw mapMysqlError(err, ctx);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // A connection left mid-result can't be reused.
      if (finished) connection.release();
      else connection.destroy();
    }
  }

  // --- internals ---

  private connected(): State {
    if (!this.state) throw new TesseraError("not-connected", "Not connected.");
    return this.state;
  }

  private context(state: State, operation: ErrorContext["operation"]): ErrorContext {
    return { operation, server: describeServer(state.settings), user: state.settings.user, database: state.settings.database };
  }

  /**
   * Runs `work` on a pooled connection, mapping errors. With a signal,
   * aborting stops the statement on the server (KILL QUERY).
   */
  private async run<T>(state: State, operation: ErrorContext["operation"], work: (q: PoolConnection) => Promise<T>, signal?: AbortSignal): Promise<T> {
    throwIfCancelled(signal);
    const ctx = this.context(state, operation);
    let connection: PoolConnection;
    try {
      connection = await state.pool.getConnection();
      if (state.settings.readOnly) await connection.query("SET SESSION TRANSACTION READ ONLY");
    } catch (err) {
      throw mapMysqlError(err, ctx);
    }
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      void killQuery(state, connection.threadId);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await work(connection);
      if (cancelled) throw new CancelledError();
      return result;
    } catch (err) {
      if (cancelled) throw new CancelledError();
      throw mapMysqlError(err, ctx);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (cancelled) connection.destroy();
      else connection.release();
    }
  }

  private queryConnection(state: State): Promise<Connection> {
    if (!state.queryConnection) {
      const pending: Promise<Connection> = (async () => {
        const connection = await mysql.createConnection({ ...connectionConfig(state.settings, state.secret), multipleStatements: true });
        const forget = () => {
          if (state.queryConnection === pending) delete state.queryConnection;
        };
        connection.on("error", forget);
        connection.on("end", forget);
        if (state.settings.readOnly) await connection.query("SET SESSION TRANSACTION READ ONLY");
        return connection;
      })();
      pending.catch(() => {
        if (state.queryConnection === pending) delete state.queryConnection;
      });
      state.queryConnection = pending;
    }
    return state.queryConnection;
  }
}

const factory: AdapterFactory = {
  engine: "mysql",
  displayName: "MySQL / MariaDB",
  capabilities,
  connectionFields,
  usesPassword: true,
  tunnelTarget: (config) => {
    const { host, port } = parseSettings(config);
    return { host, port };
  },
  isLocal: (config) => localWhen(() => isLoopbackHost(parseSettings(config).host)),
  create: () => new MysqlAdapter(),
};
export default factory;

// --- helpers ---

/** information_schema sometimes returns names as binary strings; read them as text. */
function text(value: unknown): string {
  return Buffer.isBuffer(value) ? value.toString("utf8") : String(value ?? "");
}

/** Asks the server to stop whatever `threadId` is running, over a separate short-lived connection. */
async function killQuery(state: State, threadId: number): Promise<void> {
  let killer: Connection | undefined;
  try {
    killer = await mysql.createConnection(connectionConfig(state.settings, state.secret));
    await killer.query(`KILL QUERY ${Number(threadId)}`);
  } catch {
    // Best effort: the session manager has already reported the call as cancelled.
  } finally {
    await killer?.end().catch(() => undefined);
  }
}

async function inTransaction<T>(q: PoolConnection, work: () => Promise<T>): Promise<T> {
  await q.beginTransaction();
  try {
    const result = await work();
    await q.commit();
    return result;
  } catch (err) {
    await q.rollback().catch(() => undefined);
    throw err;
  }
}

function splitTable(target: ObjectRef): [database: string, table: string] {
  const [database, table, ...rest] = target.path;
  if (!database || !table || rest.length > 0 || (target.kind !== "table" && target.kind !== "view")) {
    throw new TesseraError("invalid-input", "Expected a table or view path: database, table.");
  }
  return [database, table];
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new TesseraError("invalid-input", "Invalid page cursor.");
  return offset;
}

async function tableInfo(q: Queryable, target: ObjectRef): Promise<TableInfo> {
  const [database, table] = splitTable(target);
  const [rows] = await q.query(
    `SELECT c.COLUMN_NAME AS name, c.COLUMN_TYPE AS type, c.IS_NULLABLE AS nullable,
            t.TABLE_TYPE AS tableType, t.TABLE_ROWS AS tableRows
     FROM information_schema.COLUMNS c
     JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
     WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ?
     ORDER BY c.ORDINAL_POSITION`,
    [database, table],
  );
  const columns = rows as { name: unknown; type: unknown; nullable: unknown; tableType: unknown; tableRows: unknown }[];
  const first = columns[0];
  if (!first) throw new TesseraError("not-found", `"${database}.${table}" doesn't exist.`);

  const [keyRows] = await q.query(
    `SELECT COLUMN_NAME AS name FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = 'PRIMARY' ORDER BY SEQ_IN_INDEX`,
    [database, table],
  );
  const keyFields = (keyRows as { name: unknown }[]).map((r) => text(r.name));
  const keys = new Set(keyFields);
  const fields: FieldInfo[] = columns.map((c) => ({
    name: text(c.name),
    type: text(c.type),
    nullable: text(c.nullable) === "YES",
    isPrimaryKey: keys.has(text(c.name)),
  }));
  const isView = text(first.tableType) === "VIEW";
  const count = first.tableRows === null || first.tableRows === undefined ? undefined : Number(first.tableRows);
  return {
    kind: isView ? "view" : "table",
    fields,
    keyFields,
    columns: new Set(fields.map((f) => f.name)),
    ...(!isView && count !== undefined && Number.isFinite(count) ? { approximateCount: count } : {}),
  };
}

type RawResult = unknown;

/**
 * mysql2 returns one result for a single statement and an array of results
 * for several; rows come as arrays (rowsAsArray) so repeated column names
 * survive. Each becomes a StatementResult; repeated names become a, a_2, ….
 */
export function statementResults(raw: RawResult, fields: unknown): StatementResult[] {
  const multi = Array.isArray(fields)
    ? fields.length > 0 && (Array.isArray(fields[0]) || fields[0] === undefined || fields[0] === null)
    : Array.isArray(raw) && raw.some((r) => !Array.isArray(r));
  if (!multi) return [oneResult(raw, fields as FieldPacket[] | undefined)];
  const list = raw as unknown[];
  const fieldLists = (Array.isArray(fields) ? fields : []) as (FieldPacket[] | undefined)[];
  return list.map((r, i) => oneResult(r, fieldLists[i]));
}

function oneResult(raw: unknown, fields: FieldPacket[] | undefined): StatementResult {
  if (!Array.isArray(raw) || !fields) {
    const header = raw as Partial<ResultSetHeader> | undefined;
    return { fields: [], records: [], ...(typeof header?.affectedRows === "number" ? { affected: header.affectedRows } : {}) };
  }
  const info = resultFields(fields);
  const names = info.map((f) => f.name);
  const rows = raw as unknown[][];
  const kept = rows.slice(0, MAX_QUERY_ROWS);
  return {
    fields: info,
    records: kept.map((row) => Object.fromEntries(names.map((name, i) => [name, toJsonSafe(row[i])]))),
    ...(rows.length > MAX_QUERY_ROWS ? { truncated: true } : {}),
  };
}

/** A result's columns. Names can repeat (`id` from two joined tables); all are kept, as id, id_2, …. */
function resultFields(fields: FieldPacket[]): FieldInfo[] {
  const seen = new Map<string, number>();
  return fields.map((f) => {
    const n = (seen.get(f.name) ?? 0) + 1;
    seen.set(f.name, n);
    return { name: n === 1 ? f.name : `${f.name}_${n}`, type: typeName(f), nullable: true, isPrimaryKey: false };
  });
}
