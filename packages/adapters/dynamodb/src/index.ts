import {
  DeleteItemCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ExecuteStatementCommand,
  ListTablesCommand,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  UpdateItemCommand,
  type DynamoDBClientConfig,
  type TableDescription,
} from "@aws-sdk/client-dynamodb";
import {
  analyzeSql,
  CancelledError,
  TesseraError,
  throwIfCancelled,
  isLoopbackHost,
  localWhen,
  type AdapterCapabilities,
  type AdapterFactory,
  type ConnectionConfig,
  type DatabaseAdapter,
  type DataRecord,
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
import { mapDynamoError, type ErrorContext } from "./errors.js";
import { connectionFields, describeServer, parseSettings, type DynamoSettings } from "./options.js";
import {
  compareRecords,
  decodeKey,
  encodeKey,
  inferFields,
  keyTypeName,
  passes,
  toAttribute,
  toKeyAttribute,
  toRecord,
  type Item,
  type KeyType,
  type TypeName,
} from "./values.js";

/** Largest page `read` returns, whatever the caller asks for. */
export const MAX_PAGE_SIZE = 1000;
/** Items kept per statement in `runQuery`; the rest are left unread and the result is marked truncated. */
export const MAX_QUERY_ROWS = 10_000;
/**
 * Most items `read` goes through to filter or sort in Tessera. A bigger
 * table needs a filter on its partition key, which reads one partition
 * with Query instead of scanning (or the query editor).
 */
export const SCAN_LIMIT = 10_000;
/** Most items `stream` holds to sort an export. Filtering alone streams any number. */
export const STREAM_SORT_LIMIT = 100_000;
/** Items `describe` reads to infer a table's fields. */
const SAMPLE_SIZE = 200;
/** Writes sent at once by `insert` and `delete`. */
const WRITE_CONCURRENCY = 16;
/** How long a table's key and sampled fields are reused before asking again. */
const TABLE_TTL_MS = 30_000;

/**
 * Items are documents: attributes beyond the key differ from item to item,
 * so fields are inferred from a sample, as for MongoDB. No transactions:
 * writes are single-item and conditional, so a duplicate key is refused and
 * missing keys count as unchanged.
 */
const capabilities: AdapterCapabilities = {
  model: "document",
  queryLanguage: "partiql",
  transactions: false,
  schemas: false,
  streaming: true,
};

interface Table {
  /** The partition key, then the sort key when there is one. */
  keys: { name: string; type: KeyType }[];
  /** The key, then attributes found in a sample of items. */
  fields: FieldInfo[];
  description: TableDescription;
  at: number;
}

interface State {
  client: DynamoDBClient;
  settings: DynamoSettings;
  tables: Map<string, Table>;
}

/**
 * Amazon DynamoDB, or DynamoDB Local. Object paths are `[table]`, in the
 * connection's region. The query editor runs PartiQL.
 *
 * Reads: without a filter or sort, a table is scanned a page at a time.
 * Filters and sorts run in Tessera over at most SCAN_LIMIT items, so the
 * grid never scans a big table unbounded; "equals" on the partition key
 * reads just that partition with Query.
 *
 * Connection options: `region`, `auth` ("default": the AWS SDK's own chain,
 * with `profile`; or "keys": `accessKeyId`, with the secret as the
 * password), `endpoint`.
 */
export class DynamoAdapter implements DatabaseAdapter {
  readonly engine = "dynamodb" as const;
  readonly capabilities = capabilities;
  private state: State | undefined;

  async connect(config: ConnectionConfig, secret?: string): Promise<void> {
    await this.disconnect();
    const settings = parseSettings(config);
    const client = new DynamoDBClient(clientConfig(settings, secret));
    try {
      await client.send(new ListTablesCommand({ Limit: 1 }));
    } catch (err) {
      client.destroy();
      throw mapDynamoError(err, this.context("connect", settings));
    }
    this.state = { client, settings, tables: new Map() };
  }

  async disconnect(): Promise<void> {
    const state = this.state;
    this.state = undefined;
    state?.client.destroy();
  }

  async ping(): Promise<void> {
    await this.send("browse", (c, o) => c.send(new ListTablesCommand({ Limit: 1 }), o));
  }

  async listNamespaces(parent?: ObjectRef): Promise<Namespace[]> {
    if (parent) return [];
    const names: string[] = [];
    let start: string | undefined;
    do {
      const page = await this.send("browse", (c, o) => c.send(new ListTablesCommand(start ? { ExclusiveStartTableName: start } : {}), o));
      names.push(...(page.TableNames ?? []));
      start = page.LastEvaluatedTableName;
    } while (start);
    return names.sort((a, b) => a.localeCompare(b)).map((name) => ({ path: [name], kind: "table", hasChildren: false }));
  }

  async describe(target: ObjectRef): Promise<ObjectInfo> {
    const table = await this.table(target, true);
    const d = table.description;
    const keyFields = table.keys.map((k) => k.name);
    const indexes: IndexInfo[] = [
      { name: "primary key", fields: keyFields, unique: true, primary: true },
      ...[...(d.GlobalSecondaryIndexes ?? []), ...(d.LocalSecondaryIndexes ?? [])].map((index) => ({
        name: index.IndexName ?? "?",
        fields: (index.KeySchema ?? []).map((k) => k.AttributeName ?? "?"),
        unique: false,
        primary: false,
      })),
    ];
    const info: ObjectInfo = { ref: target, fields: table.fields, keyFields, indexes };
    if (d.ItemCount !== undefined) info.approximateCount = d.ItemCount;
    return info;
  }

  async read(target: ObjectRef, options: ReadOptions, operation?: OperationOptions): Promise<Page> {
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const table = await this.table(target);
    checkFields(table, options.filters, options.sort);
    const limit = Math.min(Math.max(1, Math.floor(options.limit) || 1), MAX_PAGE_SIZE);
    const cursor = parseCursor(options.cursor);
    const name = target.path[0]!;

    if (!options.filters?.length && !options.sort?.length) {
      if (cursor?.offset !== undefined) throw badCursor();
      const result = await this.send("read", (c, o) => c.send(new ScanCommand({ TableName: name, Limit: limit, ...(cursor?.key ? { ExclusiveStartKey: cursor.key } : {}) }), o), signal);
      const items = result.Items ?? [];
      const fields = inferFields(items, table.fields);
      const page: Page = { records: items.map((item) => toRecord(item, fields)), fields };
      if (result.LastEvaluatedKey) page.nextCursor = `k:${encodeKey(result.LastEvaluatedKey)}`;
      return page;
    }

    if (cursor?.key !== undefined) throw badCursor();
    const items: Item[] = [];
    let scanned = 0;
    for await (const page of this.scan(target, table, options.filters, signal)) {
      scanned += page.length;
      if (scanned > SCAN_LIMIT) {
        throw new TesseraError(
          "invalid-input",
          `Tessera filters and sorts at most ${SCAN_LIMIT.toLocaleString("en-US")} items of a DynamoDB table, and this one has more. ` +
            `Filter on ${table.keys[0]!.name} with "equals" to read one partition, or use the query editor.`,
        );
      }
      items.push(...page);
    }
    const fields = inferFields(items, table.fields);
    const records = items.map((item) => toRecord(item, fields)).filter((r) => (options.filters ?? []).every((f) => passes(r, f)));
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
      let next: string | undefined;
      let first = true;
      do {
        const result = await this.send("query", (c, o) => c.send(new ExecuteStatementCommand({ Statement: source.text, ...(next ? { NextToken: next } : {}) }), o), signal);
        const items = result.Items ?? [];
        const fields = inferFields(items);
        if (first || items.length > 0) yield { fields, records: items.map((item) => toRecord(item, fields)) };
        first = false;
        next = result.NextToken;
      } while (next);
      return;
    }
    const table = await this.table(source.target);
    checkFields(table, source.filters, source.sort);
    const convert = (items: Item[]) => {
      const fields = inferFields(items, table.fields);
      return { fields, records: items.map((item) => toRecord(item, fields)).filter((r) => (source.filters ?? []).every((f) => passes(r, f))) };
    };
    if (source.sort?.length) {
      const items: Item[] = [];
      for await (const page of this.scan(source.target, table, source.filters, signal)) {
        items.push(...page);
        if (items.length > STREAM_SORT_LIMIT) {
          throw new TesseraError(
            "invalid-input",
            `Tessera sorts at most ${STREAM_SORT_LIMIT.toLocaleString("en-US")} items of a DynamoDB table for an export, and this one has more. Export it without sorting.`,
          );
        }
      }
      const { fields, records } = convert(items);
      records.sort((a, b) => compareRecords(a, b, source.sort!));
      for (let i = 0; i === 0 || i < records.length; i += 1000) yield { fields, records: records.slice(i, i + 1000) };
      return;
    }
    let yielded = false;
    for await (const page of this.scan(source.target, table, source.filters, signal)) {
      const batch = convert(page);
      if (batch.records.length === 0) continue;
      yielded = true;
      yield batch;
    }
    if (!yielded) yield { fields: table.fields, records: [] };
  }

  async insert(target: ObjectRef, records: DataRecord[]): Promise<WriteResult> {
    const table = await this.table(target);
    const items = records.map((record) => {
      const item: Item = {};
      for (const key of table.keys) item[key.name] = toKeyAttribute(record[key.name], key.type, key.name);
      for (const [name, value] of Object.entries(record)) {
        // A null is a missing attribute: DynamoDB items only hold the attributes they have.
        if (item[name] !== undefined || value === null || value === undefined) continue;
        item[name] = toAttribute(value, fieldType(table, name), name);
      }
      return item;
    });
    let affected = 0;
    await runAll(items, async (item) => {
      try {
        const put = new PutItemCommand({ TableName: target.path[0]!, Item: item, ConditionExpression: "attribute_not_exists(#k)", ExpressionAttributeNames: { "#k": table.keys[0]!.name } });
        await this.send("write", (c, o) => c.send(put, o));
      } catch (err) {
        if (isConditionFailure(err)) throw new TesseraError("constraint-violation", "An item with this key already exists.", { cause: err });
        throw err;
      }
      affected++;
    });
    return { affected };
  }

  async update(target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult> {
    const table = await this.table(target);
    const names = Object.keys(changes);
    if (names.length === 0) return { affected: 0 };
    const keyNames = table.keys.map((k) => k.name);
    const changedKey = names.filter((n) => keyNames.includes(n));
    if (changedKey.length > 0) {
      throw new TesseraError("invalid-input", `DynamoDB can't change key attributes (${changedKey.join(", ")}). Delete the item and add it again instead.`);
    }
    const attributeNames: Record<string, string> = { "#k": keyNames[0]! };
    const values: Item = {};
    const set: string[] = [];
    const remove: string[] = [];
    names.forEach((name, i) => {
      attributeNames[`#a${i}`] = name;
      if (changes[name] === null || changes[name] === undefined) remove.push(`#a${i}`);
      else {
        values[`:v${i}`] = toAttribute(changes[name], fieldType(table, name), name);
        set.push(`#a${i} = :v${i}`);
      }
    });
    const expression = [set.length ? `SET ${set.join(", ")}` : "", remove.length ? `REMOVE ${remove.join(", ")}` : ""].filter(Boolean).join(" ");
    try {
      const command = new UpdateItemCommand({
        TableName: target.path[0]!,
        Key: itemKey(table, key),
        UpdateExpression: expression,
        ConditionExpression: "attribute_exists(#k)",
        ExpressionAttributeNames: attributeNames,
        ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
      });
      await this.send("write", (c, o) => c.send(command, o));
    } catch (err) {
      if (isConditionFailure(err)) return { affected: 0 };
      throw err;
    }
    return { affected: 1 };
  }

  async delete(target: ObjectRef, keys: RecordKey[]): Promise<WriteResult> {
    const table = await this.table(target);
    const itemKeys = keys.map((key) => itemKey(table, key));
    let affected = 0;
    await runAll(itemKeys, async (Key) => {
      try {
        const command = new DeleteItemCommand({ TableName: target.path[0]!, Key, ConditionExpression: "attribute_exists(#k)", ExpressionAttributeNames: { "#k": table.keys[0]!.name } });
        await this.send("write", (c, o) => c.send(command, o));
        affected++;
      } catch (err) {
        if (!isConditionFailure(err)) throw err;
      }
    });
    return { affected };
  }

  analyzeQuery(text: string): StatementAnalysis[] {
    return analyzeSql(text);
  }

  async runQuery(text: string, operation?: OperationOptions): Promise<ResultSet> {
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const started = performance.now();
    const statements = analyzeSql(text);
    if (statements.length === 0) throw new TesseraError("invalid-input", "There's no statement to run.");
    const results: StatementResult[] = [];
    for (const statement of statements) {
      const items: Item[] = [];
      let next: string | undefined;
      let truncated = false;
      do {
        const result = await this.send("query", (c, o) => c.send(new ExecuteStatementCommand({ Statement: statement.text, ...(next ? { NextToken: next } : {}) }), o), signal);
        for (const item of result.Items ?? []) {
          if (items.length === MAX_QUERY_ROWS) {
            truncated = true;
            break;
          }
          items.push(item);
        }
        next = result.NextToken;
        if (items.length >= MAX_QUERY_ROWS && next) truncated = true;
      } while (next && !truncated);
      if (statement.kind === "read") {
        const fields = inferFields(items);
        const entry: StatementResult = { fields, records: items.map((item) => toRecord(item, fields)) };
        if (truncated) entry.truncated = true;
        results.push(entry);
      } else {
        results.push({ fields: [], records: [], note: "Done." });
      }
    }
    return { results, durationMs: Math.round(performance.now() - started) };
  }

  // --- Helpers ---

  private connected(): State {
    if (!this.state) throw new TesseraError("not-connected", "Not connected. Connect first.");
    return this.state;
  }

  private context(operation: ErrorContext["operation"], settings: DynamoSettings): ErrorContext {
    return { operation, server: describeServer(settings) };
  }

  /** Sends one request, mapping errors; aborting `signal` cancels it. */
  private async send<Output>(
    operation: ErrorContext["operation"],
    request: (client: DynamoDBClient, options: { abortSignal?: AbortSignal }) => Promise<Output>,
    signal?: AbortSignal,
  ): Promise<Output> {
    const state = this.connected();
    throwIfCancelled(signal);
    try {
      const running = request(state.client, signal ? { abortSignal: signal } : {});
      return await (signal ? untilAborted(running, signal) : running);
    } catch (err) {
      throw mapDynamoError(err, this.context(operation, state.settings));
    }
  }

  /** A table's key and sampled fields, cached for a while unless `fresh`; `not-found` when it doesn't exist. */
  private async table(target: ObjectRef, fresh = false): Promise<Table> {
    const state = this.connected();
    if (target.path.length !== 1 || target.kind !== "table") throw new TesseraError("invalid-input", "Choose a table.");
    const name = target.path[0]!;
    const cached = state.tables.get(name);
    if (cached && !fresh && Date.now() - cached.at < TABLE_TTL_MS) return cached;
    const { Table: description } = await this.send("browse", (c, o) => c.send(new DescribeTableCommand({ TableName: name }), o));
    if (!description) throw new TesseraError("not-found", `There's no table "${name}".`);
    const types = new Map((description.AttributeDefinitions ?? []).map((a) => [a.AttributeName, a.AttributeType as KeyType]));
    const schema = description.KeySchema ?? [];
    const keys = ["HASH", "RANGE"].flatMap((role) =>
      schema.filter((k) => k.KeyType === role).map((k) => ({ name: k.AttributeName!, type: types.get(k.AttributeName) ?? ("S" as KeyType) })),
    );
    const sample = await this.send("browse", (c, o) => c.send(new ScanCommand({ TableName: name, Limit: SAMPLE_SIZE }), o));
    const keyFields = keys.map((k): FieldInfo => ({ name: k.name, type: keyTypeName(k.type), nullable: false, isPrimaryKey: true }));
    const items = sample.Items ?? [];
    const fields = inferFields(items, keyFields).map((f) => (f.isPrimaryKey || items.length > 0 ? f : { ...f, nullable: true }));
    const table: Table = { keys, fields, description, at: Date.now() };
    state.tables.set(name, table);
    return table;
  }

  /**
   * A table's items, a page (up to 1 MB) at a time. When `filters` hold
   * "equals" on the partition key, only that partition is read, with Query.
   */
  private async *scan(target: ObjectRef, table: Table, filters: Filter[] | undefined, signal: AbortSignal | undefined): AsyncGenerator<Item[]> {
    const name = target.path[0]!;
    const hash = table.keys[0]!;
    const eq = filters?.find((f) => f.field === hash.name && f.op === "eq" && f.value !== null && f.value !== undefined);
    let start: Item | undefined;
    do {
      const from = start ? { ExclusiveStartKey: start } : {};
      const command = eq
        ? new QueryCommand({
            TableName: name,
            KeyConditionExpression: "#k = :k",
            ExpressionAttributeNames: { "#k": hash.name },
            ExpressionAttributeValues: { ":k": toKeyAttribute(eq.value, hash.type, hash.name) },
            ...from,
          })
        : new ScanCommand({ TableName: name, ...from });
      const result = command instanceof QueryCommand ? await this.send("read", (c, o) => c.send(command, o), signal) : await this.send("read", (c, o) => c.send(command, o), signal);
      yield result.Items ?? [];
      start = result.LastEvaluatedKey;
    } while (start);
  }
}

function clientConfig(settings: DynamoSettings, secret: string | undefined): DynamoDBClientConfig {
  const config: DynamoDBClientConfig = {
    region: settings.region,
    maxAttempts: 3,
    requestHandler: { connectionTimeout: 5000, requestTimeout: 60_000 },
  };
  if (settings.endpoint) config.endpoint = settings.endpoint;
  if (settings.auth === "keys") {
    if (!secret) throw new TesseraError("invalid-input", "Enter the secret access key as the connection's password.");
    config.credentials = { accessKeyId: settings.accessKeyId!, secretAccessKey: secret };
  } else if (settings.profile) {
    config.profile = settings.profile;
  }
  return config;
}

function fieldType(table: Table, name: string): TypeName | undefined {
  const type = table.fields.find((f) => f.name === name)?.type as TypeName | undefined;
  return type === "mixed" || type === "null" ? undefined : type;
}

function checkFields(table: Table, filters: Filter[] | undefined, sort: ReadOptions["sort"]): void {
  for (const field of [...(filters ?? []).map((f) => f.field), ...(sort ?? []).map((s) => s.field)]) {
    if (!table.fields.some((f) => f.name === field)) throw new TesseraError("invalid-input", `Unknown attribute "${field}".`);
  }
}

/** The key of one item: every key attribute must be given, and nothing else. */
function itemKey(table: Table, key: RecordKey): Item {
  const names = table.keys.map((k) => k.name);
  const extra = Object.keys(key).filter((n) => !names.includes(n));
  if (extra.length > 0) throw new TesseraError("invalid-input", `${extra.join(", ")} isn't part of the table's key.`);
  return Object.fromEntries(table.keys.map((k) => [k.name, toKeyAttribute(key[k.name], k.type, k.name)]));
}

function isConditionFailure(err: unknown): boolean {
  return (err as { cause?: { name?: string } } | null)?.cause?.name === "ConditionalCheckFailedException" || (err as { name?: string } | null)?.name === "ConditionalCheckFailedException";
}

/** Runs `work` on every item, WRITE_CONCURRENCY at a time, stopping at the first failure. */
async function runAll<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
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

interface Cursor {
  /** DynamoDB's LastEvaluatedKey, for reads it pages itself. */
  key?: Item;
  /** Items to skip, for reads Tessera filters or sorts. */
  offset?: number;
}

function parseCursor(cursor: string | undefined): Cursor | undefined {
  if (cursor === undefined) return undefined;
  if (cursor.startsWith("k:")) {
    const key = decodeKey(cursor.slice(2));
    if (key) return { key };
  }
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
  engine: "dynamodb",
  displayName: "Amazon DynamoDB",
  capabilities,
  connectionFields,
  usesPassword: true,
  // Only another endpoint, such as DynamoDB Local, can be on this computer; AWS never is.
  isLocal: (config) =>
    localWhen(() => {
      const { endpoint } = parseSettings(config);
      return endpoint !== undefined && isLoopbackHost(new URL(endpoint).hostname);
    }),
  create: () => new DynamoAdapter(),
};

export default factory;
export { parseSettings } from "./options.js";
export { mapDynamoError } from "./errors.js";
export { inferFields, numberFrom, passes, toAttribute, toJson } from "./values.js";
