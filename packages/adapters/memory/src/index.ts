import {
  createTableStatement,
  CancelledError,
  isErrorCode,
  TesseraError,
  throwIfCancelled,
  type AdapterCapabilities,
  type AdapterFactory,
  type ConnectionConfig,
  type DatabaseAdapter,
  type DataRecord,
  type FieldInfo,
  type Filter,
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
  type StreamSource,
  type WriteResult,
} from "@tessera/core";
import { seedDatabases, type Table } from "./seed.js";

/** Largest page `read` returns, whatever the caller asks for. */
export const MAX_PAGE_SIZE = 1000;

const capabilities: AdapterCapabilities = {
  model: "relational",
  queryLanguage: "sql",
  transactions: false,
  schemas: false,
  // Lets the document editor be tried without a MongoDB server.
  documentEditing: true,
  streaming: true,
  tableCreation: { types: { text: "text", integer: "integer", number: "real", boolean: "boolean", date: "date", datetime: "timestamp" } },
};

const SELECT_ALL = /^select\s+\*\s+from\s+(?:(\w+)\.)?(\w+)$/i;
const QUERY_HELP ="The memory adapter understands: SELECT * FROM <table>, SLEEP <ms>, FAIL <error-code>.";

/**
 * A fake relational database held in memory, for development and tests.
 * Each adapter instance gets its own copy of the sample data.
 *
 * Connection options it understands:
 * - `requirePassword` (boolean): connect fails with `auth-failed` unless the password is "memory"
 * - `connectDelayMs` (number): wait this long before connecting, to test timeouts
 */
export class MemoryAdapter implements DatabaseAdapter {
  readonly engine = "memory" as const;
  readonly capabilities = capabilities;
  private databases: Map<string, Map<string, Table>> | undefined;

  async connect(config: ConnectionConfig, secret?: string): Promise<void> {
    const delay = config.options["connectDelayMs"];
    if (typeof delay === "number" && delay > 0) await sleep(delay);
    if (config.options["requirePassword"] === true && secret !== "memory") {
      throw new TesseraError("auth-failed", "Wrong password. (The memory adapter's password is \"memory\".)");
    }
    this.databases = seedDatabases();
  }

  async disconnect(): Promise<void> {
    this.databases = undefined;
  }

  /**
   * Adds or replaces a table, for tests (e.g. the shared adapter contract
   * suite). Real adapters create test tables with SQL instead.
   */
  loadTable(database: string, name: string, table: Table): void {
    const dbs = this.db();
    if (!dbs.has(database)) dbs.set(database, new Map());
    dbs.get(database)!.set(name, structuredClone(table));
  }

  async ping(): Promise<void> {
    this.db();
  }

  async listNamespaces(parent?: ObjectRef): Promise<Namespace[]> {
    const dbs = this.db();
    if (!parent) return [...dbs.keys()].map((name) => ({ path: [name], kind: "database", hasChildren: true }));
    if (parent.kind !== "database" || parent.path.length !== 1) return [];
    const tables = dbs.get(parent.path[0]!);
    if (!tables) throw notFound(parent);
    return [...tables.keys()].map((name) => ({ path: [parent.path[0]!, name], kind: "table", hasChildren: false }));
  }

  async createTable(parent: ObjectRef, name: string, columns: NewColumn[]): Promise<ObjectRef> {
    const [database] = newTablePath(parent, 1, name, "a database") as [string, string];
    createTableStatement(name, columns, (n) => n);
    const tables = this.db().get(database);
    if (!tables) throw notFound(parent);
    if (tables.has(name)) throw new TesseraError("constraint-violation", `"${name}" already exists.`);
    const fields = columns.map((c) => ({ name: c.name, type: c.type.trim(), nullable: true, isPrimaryKey: false }));
    tables.set(name, { fields, keyFields: [], rows: [] });
    return { path: [database, name], kind: "table" };
  }

  async describe(target: ObjectRef): Promise<ObjectInfo> {
    const table = this.table(target);
    return { ref: target, fields: table.fields, keyFields: table.keyFields, approximateCount: table.rows.length };
  }

  async read(target: ObjectRef, options: ReadOptions, operation?: OperationOptions): Promise<Page> {
    throwIfCancelled(operation?.signal);
    const table = this.table(target);
    let rows = table.rows.filter((row) => (options.filters ?? []).every((f) => matches(row, f, table.fields)));
    for (const { field } of options.sort ?? []) assertField(table, field);
    if (options.sort?.length) rows = [...rows].sort((a, b) => compareRows(a, b, options.sort!));

    const offset = options.cursor === undefined ? 0 : Number.parseInt(options.cursor, 10);
    if (!Number.isInteger(offset) || offset < 0) throw new TesseraError("invalid-input", "Invalid page cursor.");
    const limit = Math.min(Math.max(1, options.limit), MAX_PAGE_SIZE);
    const records = rows.slice(offset, offset + limit).map((r) => ({ ...r }));
    const next = offset + limit;
    return next < rows.length ? { records, fields: table.fields, nextCursor: String(next) } : { records, fields: table.fields };
  }

  async insert(target: ObjectRef, records: DataRecord[]): Promise<WriteResult> {
    const table = this.table(target);
    const added: DataRecord[] = [];
    for (const record of records) {
      for (const field of Object.keys(record)) assertField(table, field);
      for (const key of table.keyFields) {
        if (record[key] === undefined || record[key] === null) {
          throw new TesseraError("constraint-violation", `"${key}" is required.`);
        }
      }
      const key = pick(record, table.keyFields);
      if ([...table.rows, ...added].some((row) => sameKey(row, key))) {
        throw new TesseraError("constraint-violation", `A row with ${describeKey(key)} already exists.`);
      }
      added.push({ ...Object.fromEntries(table.fields.map((f) => [f.name, null])), ...record });
    }
    table.rows.push(...added);
    return { affected: added.length };
  }

  async update(target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult> {
    const table = this.table(target);
    for (const field of Object.keys(changes)) assertField(table, field);
    const row = table.rows.find((r) => sameKey(r, key));
    if (!row) return { affected: 0 };
    const nextKey = pick({ ...row, ...changes }, table.keyFields);
    if (!sameKey(row, nextKey) && table.rows.some((r) => sameKey(r, nextKey))) {
      throw new TesseraError("constraint-violation", `A row with ${describeKey(nextKey)} already exists.`);
    }
    Object.assign(row, changes);
    return { affected: 1 };
  }

  async delete(target: ObjectRef, keys: RecordKey[]): Promise<WriteResult> {
    const table = this.table(target);
    const before = table.rows.length;
    table.rows = table.rows.filter((row) => !keys.some((key) => sameKey(row, key)));
    return { affected: before - table.rows.length };
  }

  // Document editing: rows as documents. New fields are added to the table, as a schemaless store would allow.

  async getDocument(target: ObjectRef, key: RecordKey): Promise<DataRecord> {
    const row = this.table(target).rows.find((r) => sameKey(r, key));
    if (!row) throw new TesseraError("not-found", `No row with ${describeKey(key)}.`);
    return structuredClone(row);
  }

  async replaceDocument(target: ObjectRef, key: RecordKey, document: DataRecord): Promise<WriteResult> {
    const table = this.table(target);
    const index = table.rows.findIndex((r) => sameKey(r, key));
    if (index < 0) throw new TesseraError("not-found", `No row with ${describeKey(key)}.`);
    const next = { ...key, ...document };
    if (!sameKey(next, key)) throw new TesseraError("invalid-input", "The key can't be changed.");
    addFields(table, next);
    table.rows[index] = { ...Object.fromEntries(table.fields.map((f) => [f.name, null])), ...structuredClone(next) };
    return { affected: 1 };
  }

  async insertDocument(target: ObjectRef, document: DataRecord): Promise<RecordKey> {
    const table = this.table(target);
    addFields(table, document);
    await this.insert(target, [structuredClone(document)]);
    return pick(document, table.keyFields);
  }

  /** Everything the memory adapter's query language does is a read. */
  analyzeQuery(text: string): StatementAnalysis[] {
    return text
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => ({ text: s, command: s.split(/\s+/)[0]!.toUpperCase(), kind: "read" as const }));
  }

  async runQuery(text: string, operation?: OperationOptions): Promise<ResultSet> {
    const started = performance.now();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    this.db();
    const statement = text.trim().replace(/;\s*$/, "");

    const sleepMatch = /^sleep\s+(\d+)$/i.exec(statement);
    if (sleepMatch) {
      await sleep(Number(sleepMatch[1]), signal);
      return { results: [{ fields: [], records: [], affected: 0 }], durationMs: performance.now() - started };
    }

    const failMatch = /^fail\s+([a-z-]+)$/i.exec(statement);
    if (failMatch) {
      const code = failMatch[1]!.toLowerCase();
      if (!isErrorCode(code)) throw new TesseraError("query-failed", `"${code}" isn't an error code.`);
      throw new TesseraError(code, `Simulated "${code}" error.`, {
        detail: "Raised by FAIL in the memory adapter.",
      });
    }

    const selectMatch = SELECT_ALL.exec(statement);
    if (selectMatch) {
      const ref: ObjectRef = { path: [selectMatch[1] ?? "demo", selectMatch[2]!], kind: "table" };
      const table = this.table(ref);
      return {
        results: [{ fields: table.fields, records: table.rows.slice(0, MAX_PAGE_SIZE).map((r) => ({ ...r })) }],
        durationMs: performance.now() - started,
      };
    }

    throw new TesseraError("query-failed", `Unrecognised query. ${QUERY_HELP}`);
  }

  async *stream(source: StreamSource, operation?: OperationOptions): AsyncGenerator<RecordBatch> {
    if (source.kind === "read") {
      let cursor: string | undefined;
      do {
        const page = await this.read(
          source.target,
          { limit: MAX_PAGE_SIZE, ...(source.filters ? { filters: source.filters } : {}), ...(source.sort ? { sort: source.sort } : {}), ...(cursor ? { cursor } : {}) },
          operation,
        );
        yield { fields: page.fields, records: page.records };
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return;
    }
    const match = SELECT_ALL.exec(source.text.trim().replace(/;\s*$/, ""));
    if (!match) throw new TesseraError("query-failed", `Only SELECT * FROM <table> can be streamed. ${QUERY_HELP}`);
    const table = this.table({ path: [match[1] ?? "demo", match[2]!], kind: "table" });
    for (let at = 0; at < table.rows.length; at += MAX_PAGE_SIZE) {
      throwIfCancelled(operation?.signal);
      yield { fields: table.fields, records: table.rows.slice(at, at + MAX_PAGE_SIZE).map((r) => ({ ...r })) };
      await Promise.resolve();
    }
  }

  private db(): Map<string, Map<string, Table>> {
    if (!this.databases) throw new TesseraError("not-connected", "Not connected.");
    return this.databases;
  }

  private table(ref: ObjectRef): Table {
    const [dbName, tableName, ...rest] = ref.path;
    const table = dbName && tableName && rest.length === 0 ? this.db().get(dbName)?.get(tableName) : undefined;
    if (!table) throw notFound(ref);
    return table;
  }
}

const factory: AdapterFactory = {
  engine: "memory",
  displayName: "In-memory (development)",
  capabilities,
  connectionFields: [
    {
      key: "requirePassword",
      kind: "boolean",
      label: "Require a password",
      help: 'Connecting then fails unless the password is "memory".',
    },
    { key: "connectDelayMs", kind: "number", label: "Connect delay (ms)", placeholder: "0", min: 0, max: 600_000 },
  ],
  usesPassword: true,
  isLocal: () => true,
  create: () => new MemoryAdapter(),
};
export default factory;
export type { Table } from "./seed.js";

function notFound(ref: ObjectRef): TesseraError {
  return new TesseraError("not-found", `"${ref.path.join(".")}" doesn't exist.`);
}

/** Adds fields a document has that the table doesn't, as nullable JSON. */
function addFields(table: Table, record: DataRecord): void {
  for (const name of Object.keys(record)) {
    if (!table.fields.some((f) => f.name === name)) table.fields.push({ name, type: "json", nullable: true, isPrimaryKey: false });
  }
}

function assertField(table: Table, field: string): void {
  if (!table.fields.some((f) => f.name === field)) {
    throw new TesseraError("invalid-input", `Unknown column "${field}".`);
  }
}

function matches(row: DataRecord, filter: Filter, fields: FieldInfo[]): boolean {
  if (!fields.some((f) => f.name === filter.field)) {
    throw new TesseraError("invalid-input", `Unknown column "${filter.field}".`);
  }
  const value = row[filter.field];
  const target = filter.value;
  switch (filter.op) {
    case "eq":
      return value === target;
    case "neq":
      return value !== target;
    case "lt":
      return compare(value, target) < 0;
    case "lte":
      return compare(value, target) <= 0;
    case "gt":
      return compare(value, target) > 0;
    case "gte":
      return compare(value, target) >= 0;
    case "contains":
      return String(value ?? "").toLowerCase().includes(String(target ?? "").toLowerCase());
    case "isNull":
      return value === null || value === undefined;
    case "notNull":
      return value !== null && value !== undefined;
  }
}

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

function compareRows(a: DataRecord, b: DataRecord, sort: NonNullable<ReadOptions["sort"]>): number {
  for (const { field, direction } of sort) {
    const result = compare(a[field], b[field]);
    if (result !== 0) return direction === "asc" ? result : -result;
  }
  return 0;
}

function pick(record: DataRecord, fields: string[]): RecordKey {
  return Object.fromEntries(fields.map((f) => [f, record[f]]));
}

function sameKey(row: DataRecord, key: RecordKey): boolean {
  const entries = Object.entries(key);
  return entries.length > 0 && entries.every(([field, value]) => row[field] === value);
}

function describeKey(key: RecordKey): string {
  return Object.entries(key)
    .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
    .join(", ");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError());
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
