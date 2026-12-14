import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createTableStatement,
  analyzeSql,
  groupForeignKeys,
  isTesseraError,
  TesseraError,
  throwIfCancelled,
  type AdapterCapabilities,
  type AdapterFactory,
  type ChangeSet,
  type ChangeSetResult,
  type ConnectionConfig,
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
import { HostClient } from "./client.js";
import { mapSqliteError, type ErrorContext } from "./errors.js";
import { connectionFields, parseSettings, type SqliteSettings } from "./options.js";
import type { ColumnMeta, FetchResult, QueryResult, SqlValue, Statement, TransactionResult } from "./protocol.js";
import { assertColumns, changeStatements, ident, inlineSql, insertStatement, keyCondition, orderClause, prepareValue, whereClause } from "./sql.js";
import { declaredType, resultType, toJsonSafe } from "./values.js";

export { SQLITE_FILE_FILTERS } from "./options.js";

/** Largest page `read` returns, whatever the caller asks for. */
export const MAX_PAGE_SIZE = 1000;
/** Rows kept per statement in `runQuery`; the rest are dropped and the result is marked truncated. */
export const MAX_QUERY_ROWS = 10_000;
/** Rows per batch from `stream`. */
const STREAM_BATCH = 1000;
/** Keys per DELETE statement. */
const DELETE_BATCH = 500;
const DIALECT = { sqlite: true };

const capabilities: AdapterCapabilities = {
  model: "relational",
  queryLanguage: "sql",
  transactions: true,
  schemas: false,
  streaming: true,
  tableCreation: { types: { text: "TEXT", integer: "INTEGER", number: "REAL", boolean: "INTEGER", date: "TEXT", datetime: "TEXT" } },
};

interface TableInfo {
  kind: "table" | "view";
  fields: FieldInfo[];
  keyFields: string[];
  columns: Set<string>;
  /** For tables without a primary key: the name `read` selects the rowid as, which is then the key. */
  rowid?: string;
}

interface State {
  settings: SqliteSettings;
  /** Browsing, reading and editing. */
  main: HostClient;
  /** The query editor's own connection, so its transactions and temporary tables last across runs. */
  query?: HostClient;
}

/**
 * SQLite database files. Object paths are `[table]`: tables and views of the
 * file's main database, at the top level.
 *
 * node:sqlite (built into Node and Electron, so there's no native module to
 * rebuild) runs in helper processes (host.ts), so a slow statement never
 * blocks the app and cancelling can stop it (see client.ts).
 *
 * Connection options: `path`, the database file's full path.
 */
export class SqliteAdapter implements DatabaseAdapter {
  readonly engine = "sqlite" as const;
  readonly capabilities = capabilities;
  private state: State | undefined;

  /** `hostPath`: the host script, host.ts or the app's bundled copy of it. */
  constructor(private readonly hostPath: string) {}

  async connect(config: ConnectionConfig): Promise<void> {
    const settings = parseSettings(config);
    try {
      const file = await stat(settings.path);
      if (!file.isFile()) throw new TesseraError("invalid-input", `${settings.path} is a folder, not a database file.`);
    } catch (err) {
      if (isTesseraError(err)) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new TesseraError("not-found", `There's no file at ${settings.path}. Choose another file, or create a new database.`);
      throw new TesseraError("permission-denied", `Couldn't read ${settings.path}.`, { detail: (err as Error).message, cause: err });
    }
    const state: State = { settings, main: this.client(settings) };
    try {
      // Reading the schema checks that the file really is a SQLite database.
      await state.main.request({ op: "query", statement: { sql: "SELECT count(*) FROM sqlite_schema" } });
    } catch (err) {
      await state.main.close();
      throw mapSqliteError(err, context(state, "connect"));
    }
    this.state = state;
  }

  async disconnect(): Promise<void> {
    const state = this.state;
    this.state = undefined;
    if (!state) return;
    await Promise.all([state.main.close(), state.query?.close()]);
  }

  async ping(): Promise<void> {
    await this.query(this.connected(), "browse", { sql: "SELECT count(*) FROM sqlite_schema" });
  }

  async listNamespaces(parent?: ObjectRef): Promise<Namespace[]> {
    const state = this.connected();
    if (parent) return [];
    const { rows } = await this.query(state, "browse", {
      // Shadow tables (behind full-text search and the like) and SQLite's own tables are left out.
      sql: `SELECT name, type FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'view', 'virtual')
            AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`,
    });
    return rows.map(([name, type]) => ({ path: [String(name)], kind: type === "view" ? ("view" as const) : ("table" as const), hasChildren: false }));
  }

  async createTable(parent: ObjectRef, name: string, columns: NewColumn[]): Promise<ObjectRef> {
    const state = this.connected();
    newTablePath(parent, 0, name, "the database");
    await this.query(state, "write", { sql: createTableStatement(ident(name), columns, ident), params: [] });
    return { path: [name], kind: "table" };
  }

  async describe(target: ObjectRef): Promise<ObjectInfo> {
    const state = this.connected();
    const table = tableName(target);
    const info = await this.tableInfo(state, target);
    const result: ObjectInfo = { ref: target, fields: info.fields, keyFields: info.keyFields };
    if (info.kind === "view") return result;

    const { rows } = await this.query(state, "browse", {
      sql: `SELECT il.name, il."unique", il.origin, ii.name FROM pragma_index_list(?) AS il, pragma_index_info(il.name) AS ii
            ORDER BY il.seq, ii.seqno`,
      params: [table],
    });
    const indexes: IndexInfo[] = [];
    const byName = new Map<string, IndexInfo>();
    for (const [name, unique, origin, column] of rows) {
      let index = byName.get(String(name));
      if (!index) {
        index = { name: String(name), fields: [], unique: Number(unique) === 1, primary: origin === "pk" };
        byName.set(index.name, index);
        indexes.push(index);
      }
      index.fields.push(column === null ? "(expression)" : String(column));
    }
    // An INTEGER PRIMARY KEY is the rowid itself, so it has no index of its own.
    if (!info.rowid && info.keyFields.length > 0 && !indexes.some((i) => i.primary)) {
      indexes.push({ name: "PRIMARY KEY", fields: info.keyFields, unique: true, primary: true });
    }
    indexes.sort((a, b) => Number(b.primary) - Number(a.primary));
    result.indexes = indexes;

    // A key that names no columns refers to the other table's primary key. SQLite keeps no
    // names for foreign keys, so each is named after its columns.
    const keys = await this.query(state, "browse", {
      sql: `SELECT fk.id, fk."table", fk."from",
                   coalesce(fk."to", (SELECT ti.name FROM pragma_table_info(fk."table") AS ti WHERE ti.pk = fk.seq + 1))
            FROM pragma_foreign_key_list(?) AS fk ORDER BY fk.id, fk.seq`,
      params: [table],
    });
    result.foreignKeys = groupForeignKeys(
      keys.rows.map(([id, refTable, field, referenced]) => ({
        name: String(id),
        field: String(field),
        references: { path: [String(refTable)], kind: "table" },
        referencedField: String(referenced),
      })),
    ).map((key) => ({ ...key, name: `${table}_${key.fields.join("_")}_fkey` }));

    // Row counts exist only where ANALYZE has run; counting every row could take a while.
    const stats = await this.query(state, "browse", { sql: "SELECT stat FROM sqlite_stat1 WHERE tbl = ? LIMIT 1", params: [table] }).catch(() => undefined);
    const count = Number(String(stats?.rows[0]?.[0] ?? "").split(" ")[0]);
    if (stats?.rows.length && Number.isFinite(count)) result.approximateCount = count;
    return result;
  }

  async read(target: ObjectRef, options: ReadOptions, operation?: OperationOptions): Promise<Page> {
    const state = this.connected();
    throwIfCancelled(operation?.signal);
    const table = tableName(target);
    const info = await this.tableInfo(state, target);
    assertColumns([...(options.filters ?? []), ...(options.sort ?? [])].map((x) => x.field), info.columns);
    const offset = parseCursor(options.cursor);
    const limit = Math.min(Math.max(1, Math.floor(options.limit)), MAX_PAGE_SIZE);
    const params: SqlValue[] = [];
    const sql =
      `SELECT ${info.rowid ? `${info.rowid} AS ${info.rowid}, ` : ""}* FROM ${ident(table)}` +
      whereClause(options.filters, info.fields, params) +
      orderClause(options.sort, info.keyFields, info.fields.map((f) => f.name)) +
      ` LIMIT ${limit + 1} OFFSET ${offset}`;
    const result = await this.query(state, "read", { sql, params }, operation?.signal);
    const names = result.columns.map((c) => c.name);
    const records = result.rows.slice(0, limit).map((row) => Object.fromEntries(names.map((n, i) => [n, toJsonSafe(row[i] ?? null)])));
    const page: Page = { records, fields: info.fields };
    if (result.rows.length > limit) page.nextCursor = String(offset + limit);
    return page;
  }

  async insert(target: ObjectRef, records: DataRecord[]): Promise<WriteResult> {
    const state = this.connected();
    const table = tableName(target);
    if (records.length === 0) return { affected: 0 };
    const info = await this.tableInfo(state, target);
    assertColumns(new Set(records.flatMap((r) => Object.keys(r))), info.columns);
    const statements = records.map((r) => insertStatement(table, info, r)).map(({ text, values }) => ({ sql: text, params: values }));
    const { changes } = await this.transaction(state, statements, statements.map(() => false));
    return { affected: sum(changes) };
  }

  async update(target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult> {
    const state = this.connected();
    const table = tableName(target);
    const info = await this.tableInfo(state, target);
    assertColumns([...Object.keys(key), ...Object.keys(changes)], info.columns);
    const entries = Object.entries(changes);
    if (entries.length === 0) return { affected: 0 };
    const params: SqlValue[] = [];
    const set = entries
      .map(([field, value]) => {
        params.push(prepareValue(info.fields, field, value));
        return `${ident(field)} = ?`;
      })
      .join(", ");
    const where = keyCondition(key, info.fields, params);
    const result = await this.query(state, "write", { sql: `UPDATE ${ident(table)} SET ${set} WHERE ${where}`, params });
    return { affected: result.changes ?? 0 };
  }

  async delete(target: ObjectRef, keys: RecordKey[]): Promise<WriteResult> {
    const state = this.connected();
    const table = tableName(target);
    if (keys.length === 0) return { affected: 0 };
    const info = await this.tableInfo(state, target);
    assertColumns(new Set(keys.flatMap((k) => Object.keys(k))), info.columns);
    const statements: Statement[] = [];
    for (let i = 0; i < keys.length; i += DELETE_BATCH) {
      const params: SqlValue[] = [];
      const where = keys
        .slice(i, i + DELETE_BATCH)
        .map((k) => `(${keyCondition(k, info.fields, params)})`)
        .join(" OR ");
      statements.push({ sql: `DELETE FROM ${ident(table)} WHERE ${where}`, params });
    }
    const { changes } = await this.transaction(state, statements, statements.map(() => false));
    return { affected: sum(changes) };
  }

  /**
   * Runs every change in one transaction. An update or delete that matches no
   * row rolls everything back, as does any failing statement; the error names
   * the change that failed.
   */
  async applyChanges(target: ObjectRef, changes: ChangeSet): Promise<ChangeSetResult> {
    const state = this.connected();
    const table = tableName(target);
    const info = await this.tableInfo(state, target);
    const list = changeStatements(table, info, changes);
    let result: TransactionResult;
    try {
      result = await state.main.request<TransactionResult>({
        op: "transaction",
        statements: list.map((st) => ({ sql: st.text, params: st.values })),
        mustChange: list.map((st) => st.kind !== "insert"),
      });
    } catch (err) {
      const mapped = mapSqliteError(err, context(state, "write"));
      const failed = list[(err as { index?: number }).index ?? -1];
      if (!failed || !isTesseraError(mapped)) throw mapped;
      throw new TesseraError(mapped.code, `Couldn't ${failed.kind} ${failed.subject}: ${mapped.message}`, {
        ...(mapped.detail ? { detail: mapped.detail } : {}),
        cause: err,
      });
    }
    if (result.stoppedAt !== undefined) {
      const st = list[result.stoppedAt]!;
      throw new TesseraError("not-found", `Couldn't ${st.kind} ${st.subject}: it no longer exists. It may have been changed or deleted elsewhere; reload and try again.`);
    }
    const out: ChangeSetResult = { deleted: 0, updated: 0, inserted: 0 };
    list.forEach((st, i) => (out[st.kind === "delete" ? "deleted" : st.kind === "update" ? "updated" : "inserted"] += result.changes[i] ?? 0));
    return out;
  }

  async previewChanges(target: ObjectRef, changes: ChangeSet): Promise<string[]> {
    const state = this.connected();
    const info = await this.tableInfo(state, target);
    return ["BEGIN;", ...changeStatements(tableName(target), info, changes).map((st) => `${inlineSql(st.text, st.values)};`), "COMMIT;"];
  }

  analyzeQuery(text: string): StatementAnalysis[] {
    return analyzeSql(text, DIALECT);
  }

  async runQuery(text: string, operation?: OperationOptions): Promise<ResultSet> {
    const state = this.connected();
    throwIfCancelled(operation?.signal);
    const started = performance.now();
    const statements = analyzeSql(text, DIALECT);
    if (statements.length === 0) return { results: [], durationMs: 0 };
    state.query ??= this.client(state.settings);
    let raw: QueryResult[];
    try {
      raw = await state.query.request<QueryResult[]>(
        { op: "script", statements: statements.map((s) => s.text), maxRows: MAX_QUERY_ROWS },
        operation?.signal,
      );
    } catch (err) {
      throw mapSqliteError(err, context(state, "query"));
    }
    return {
      results: raw.map((r, i) => statementResult(r, changesRows(statements[i]))),
      durationMs: Math.round(performance.now() - started),
    };
  }

  /**
   * Reads in a host process of its own, so a long export doesn't hold up
   * browsing or the query editor. Stopping early ends that process.
   */
  async *stream(source: StreamSource, operation?: OperationOptions): AsyncGenerator<RecordBatch> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const ctx = context(state, source.kind === "read" ? "read" : "query");
    let statement: Statement;
    let known: Map<string, FieldInfo> | undefined;
    if (source.kind === "read") {
      const table = tableName(source.target);
      const info = await this.tableInfo(state, source.target);
      assertColumns([...(source.filters ?? []), ...(source.sort ?? [])].map((x) => x.field), info.columns);
      const params: SqlValue[] = [];
      // The table's own columns (the rowid only locates rows for editing), in the table's own order unless the grid sorts them.
      const sql = `SELECT * FROM ${ident(table)}` + whereClause(source.filters, info.fields, params) + (source.sort?.length ? orderClause(source.sort, [], []) : "");
      statement = { sql, params };
      known = new Map(info.fields.map((f) => [f.name, f]));
    } else {
      statement = { sql: analyzeSql(source.text, DIALECT)[0]?.text ?? source.text };
    }
    const client = this.client(state.settings);
    try {
      const columns = await client.request<ColumnMeta[]>({ op: "cursor", statement }, signal);
      const names = uniqueNames(columns.map((c) => c.name));
      const fields: FieldInfo[] = columns.map((c, i) => known?.get(names[i]!) ?? { name: names[i]!, type: c.type ?? "", nullable: true, isPrimaryKey: false });
      for (let first = true; ; first = false) {
        const { rows, done } = await client.request<FetchResult>({ op: "fetch", count: STREAM_BATCH }, signal);
        // An empty result still says what its columns are.
        if (rows.length > 0 || first) yield { fields, records: rows.map((row) => Object.fromEntries(names.map((name, i) => [name, toJsonSafe(row[i] ?? null)]))) };
        if (done) break;
      }
    } catch (err) {
      throw mapSqliteError(err, ctx);
    } finally {
      await client.close();
    }
  }

  // --- internals ---

  private client(settings: SqliteSettings): HostClient {
    return new HostClient(this.hostPath, { op: "open", path: settings.path, readOnly: settings.readOnly });
  }

  private connected(): State {
    if (!this.state) throw new TesseraError("not-connected", "Not connected.");
    return this.state;
  }

  private async query(state: State, operation: ErrorContext["operation"], statement: Statement, signal?: AbortSignal): Promise<QueryResult> {
    try {
      return await state.main.request<QueryResult>({ op: "query", statement }, signal);
    } catch (err) {
      throw mapSqliteError(err, context(state, operation));
    }
  }

  private async transaction(state: State, statements: Statement[], mustChange: boolean[]): Promise<TransactionResult> {
    try {
      return await state.main.request<TransactionResult>({ op: "transaction", statements, mustChange });
    } catch (err) {
      throw mapSqliteError(err, context(state, "write"));
    }
  }

  private async tableInfo(state: State, target: ObjectRef): Promise<TableInfo> {
    const table = tableName(target);
    const { rows: kinds } = await this.query(state, "browse", {
      sql: "SELECT type, wr FROM pragma_table_list WHERE schema = 'main' AND name = ?",
      params: [table],
    });
    const found = kinds[0];
    if (!found) throw new TesseraError("not-found", `"${table}" doesn't exist.`);
    const isView = found[0] === "view";
    const withoutRowid = Number(found[1]) === 1;

    // Hidden columns (of virtual tables) are left out; generated columns stay.
    const { rows } = await this.query(state, "browse", {
      sql: `SELECT name, type, "notnull", pk FROM pragma_table_xinfo(?, 'main') WHERE hidden <> 1 ORDER BY cid`,
      params: [table],
    });
    const fields: FieldInfo[] = rows.map(([name, type, notnull, pk]) => ({
      name: String(name),
      type: declaredType(type as string | null),
      nullable: Number(notnull) === 0 && Number(pk) === 0,
      isPrimaryKey: Number(pk) > 0,
    }));
    const keyFields = rows
      .filter((r) => Number(r[3]) > 0)
      .sort((a, b) => Number(a[3]) - Number(b[3]))
      .map((r) => String(r[0]));

    const info: TableInfo = { kind: isView ? "view" : "table", fields, keyFields, columns: new Set(fields.map((f) => f.name)) };
    if (!isView && !withoutRowid && keyFields.length === 0) {
      // No primary key: rows are found by rowid, under the first of its names the table doesn't use itself.
      const rowid = ["rowid", "_rowid_", "oid"].find((n) => !fields.some((f) => f.name.toLowerCase() === n));
      if (rowid) {
        info.rowid = rowid;
        info.keyFields = [rowid];
        info.fields = [{ name: rowid, type: "integer", nullable: false, isPrimaryKey: true }, ...fields];
        info.columns.add(rowid);
      }
    }
    return info;
  }
}

/**
 * The SQLite adapter, running its host from `hostPath`. The app passes its
 * bundled copy of host.ts; by default (tests, scripts) host.ts runs from
 * source, which Node 24 can do directly.
 */
export function sqliteAdapterFactory(hostPath?: string): AdapterFactory {
  return {
    engine: "sqlite",
    displayName: "SQLite",
    capabilities,
    connectionFields,
    usesPassword: false,
    // A database file is always on this computer (or a drive it mounts).
    isLocal: () => true,
    create: () => new SqliteAdapter(hostPath ?? join(dirname(fileURLToPath(import.meta.url)), "host.ts")),
  };
}

export default sqliteAdapterFactory();

// --- helpers ---

function context(state: State, operation: ErrorContext["operation"]): ErrorContext {
  return { operation, path: state.settings.path, readOnly: state.settings.readOnly };
}

function tableName(target: ObjectRef): string {
  const [table, ...rest] = target.path;
  if (!table || rest.length > 0 || (target.kind !== "table" && target.kind !== "view")) {
    throw new TesseraError("invalid-input", "Expected a table or view path: [table].");
  }
  return table;
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new TesseraError("invalid-input", "Invalid page cursor.");
  return offset;
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

/**
 * Whether a statement's change count means something. SQLite reports the
 * last INSERT, UPDATE or DELETE's count even after e.g. CREATE TABLE.
 */
function changesRows(statement: StatementAnalysis | undefined): boolean {
  if (!statement) return false;
  return ["INSERT", "UPDATE", "DELETE", "REPLACE"].includes(statement.command) || (statement.command === "WITH" && statement.kind === "write");
}

/** One statement's result for the query editor; repeated column names become a, a_2, …. */
export function statementResult(raw: QueryResult, countsRows: boolean): StatementResult {
  if (raw.columns.length === 0) {
    return { fields: [], records: [], ...(countsRows && raw.changes !== undefined ? { affected: raw.changes } : {}) };
  }
  const names = uniqueNames(raw.columns.map((c) => c.name));
  return {
    fields: raw.columns.map((c, i) => ({ name: names[i]!, type: resultType(c, raw.rows, i), nullable: true, isPrimaryKey: false })),
    records: raw.rows.map((row) => Object.fromEntries(names.map((name, i) => [name, toJsonSafe(row[i] ?? null)]))),
    ...(raw.truncated ? { truncated: true } : {}),
  };
}

/** Column names made unique: repeated ones (`id` from two joined tables) become id, id_2, …. */
function uniqueNames(names: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((name) => {
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return n === 1 ? name : `${name}_${n}`;
  });
}
