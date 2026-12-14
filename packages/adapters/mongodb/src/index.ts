import { MongoClient, type AbstractCursor, type Collection, type Document, type Filter as MongoFilter, type Sort } from "mongodb";
import {
  analyzeMongoShell,
  CancelledError,
  parseMongoShell,
  ReadOnlyConnectionError,
  TesseraError,
  throwIfCancelled,
  allLoopback,
  localWhen,
  type AdapterCapabilities,
  type AdapterFactory,
  type ChangeSet,
  type ConnectionConfig,
  type ConnectOptions,
  type DatabaseAdapter,
  type DataRecord,
  type FieldInfo,
  type Filter,
  type IndexInfo,
  type Namespace,
  newTablePath,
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
import { mapMongoError, type ErrorContext } from "./errors.js";
import { clientConfig, connectionFields, describeServer, parseSettings, serverHosts, serverOf, type MongoSettings } from "./options.js";
import { RAW_BSON, runStatement, statementCursor, type ShellSession } from "./shell.js";
import { shellLiteral } from "./preview.js";
import { fromDocumentJson, keepNumberTypes, sameId, toDocumentJson } from "./documents.js";
import { assertFieldName, escapeRegex, fromCell, inferFields, keyMatch, literalValue, toCell, toRecord } from "./values.js";

/** Largest page `read` returns, whatever the caller asks for. */
export const MAX_PAGE_SIZE = 1000;
/** Documents kept per statement in `runQuery`; the rest are dropped and the result is marked truncated. */
export const MAX_QUERY_ROWS = 10_000;
/** Documents per batch from `stream`. */
const STREAM_BATCH = 1000;
/** Documents `describe` reads to infer a collection's fields. */
export const SAMPLE_SIZE = 200;
/** Keys per deleteMany. */
const DELETE_BATCH = 500;
/** How long an inferred shape is reused by `read` before sampling again. */
const SHAPE_TTL_MS = 30_000;
/** Databases every server has, hidden from the tree. */
const SYSTEM_DATABASES = new Set(["admin", "local", "config"]);

/**
 * No transactions: they need a replica set, and a standalone server (the
 * common case for local development) has none. Staged edits are applied one
 * by one, and the app keeps the ones that fail.
 */
const capabilities: AdapterCapabilities = {
  model: "document",
  queryLanguage: "mongo",
  transactions: false,
  schemas: false,
  documentEditing: true,
  streaming: true,
  tableCreation: {},
};

interface Shape {
  kind: "collection" | "view";
  fields: FieldInfo[];
  at: number;
}

interface State {
  settings: MongoSettings;
  config: ConnectionConfig;
  client: MongoClient;
  /** The database the query editor's `db` means; `use` changes it. */
  queryDatabase: string;
  shapes: Map<string, Shape>;
}

/**
 * MongoDB. Object paths are `[database, collection]`; documents are keyed by
 * `_id`. Values are plain JSON (see values.ts); the query editor takes Mongo
 * shell commands (see mongo-shell.ts in core), parsed without running any
 * JavaScript.
 *
 * Connection options: `url` (a connection string, used instead of the rest),
 * `host` ("localhost"), `port` (27017), `database`, `user`, `authSource`,
 * `sslMode`, `directConnection`.
 */
export class MongoAdapter implements DatabaseAdapter {
  readonly engine = "mongodb" as const;
  readonly capabilities = capabilities;
  private state: State | undefined;

  async connect(config: ConnectionConfig, secret?: string, connect?: ConnectOptions): Promise<void> {
    const settings = { ...parseSettings(config), ...(connect?.via ? { via: connect.via } : {}) };
    const { url, options } = clientConfig(settings, secret);
    const client = new MongoClient(url, options);
    const ctx = context(settings, "connect", options.tls);
    try {
      await client.connect();
      await client.db("admin").command({ ping: 1 });
    } catch (err) {
      await client.close().catch(() => undefined);
      throw mapMongoError(err, ctx);
    }
    const database = settings.database ?? client.db().databaseName;
    this.state = { settings, config, client, queryDatabase: database, shapes: new Map() };
  }

  async disconnect(): Promise<void> {
    const state = this.state;
    this.state = undefined;
    await state?.client.close().catch(() => undefined);
  }

  async ping(): Promise<void> {
    const state = this.connected();
    await this.run(state, "browse", () => state.client.db("admin").command({ ping: 1 }));
  }

  async listNamespaces(parent?: ObjectRef): Promise<Namespace[]> {
    const state = this.connected();
    if (!parent) {
      return this.run(state, "browse", async () => {
        let names: string[];
        try {
          const { databases } = await state.client.db("admin").admin().listDatabases({ nameOnly: true, authorizedDatabases: true });
          names = databases.map((d) => d.name).filter((n) => !SYSTEM_DATABASES.has(n));
        } catch (err) {
          // Users limited to one database may not list them.
          if ((err as { code?: number }).code !== 13) throw err;
          names = [];
        }
        // The connection's own database, even before it has collections.
        const own = state.settings.database ?? state.client.db().databaseName;
        if ((state.settings.database || state.settings.url) && !names.includes(own)) names.push(own);
        return names.sort().map((name) => ({ path: [name], kind: "database" as const, hasChildren: true }));
      });
    }
    const [database, ...rest] = parent.path;
    if (parent.kind !== "database" || !database || rest.length > 0) return [];
    return this.run(state, "browse", async () => {
      const list = await state.client.db(database).listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray();
      return list
        .filter((c) => !c.name.startsWith("system."))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((c) => ({ path: [database, c.name], kind: c.type === "view" ? ("view" as const) : ("collection" as const), hasChildren: false }));
    });
  }

  async createTable(parent: ObjectRef, name: string): Promise<ObjectRef> {
    const state = this.connected();
    this.assertWritable(state);
    const [database] = newTablePath(parent, 1, name, "a database") as [string, string];
    await this.run(state, "write", () => state.client.db(database).createCollection(name));
    return { path: [database, name], kind: "collection" };
  }

  async describe(target: ObjectRef): Promise<ObjectInfo> {
    const state = this.connected();
    return this.run(state, "browse", async () => {
      const coll = this.collection(state, target);
      const shape = await this.shape(state, target, true);
      const info: ObjectInfo = { ref: target, fields: shape.fields, keyFields: ["_id"] };
      if (shape.kind === "view") return info;
      info.approximateCount = await coll.estimatedDocumentCount();
      const indexes = await coll.listIndexes().toArray();
      info.indexes = indexes
        .map((ix): IndexInfo => ({
          name: String(ix["name"]),
          fields: Object.keys((ix["key"] as Document) ?? {}),
          unique: ix["unique"] === true || ix["name"] === "_id_",
          primary: ix["name"] === "_id_",
        }))
        .sort((a, b) => Number(b.primary) - Number(a.primary));
      return info;
    });
  }

  async read(target: ObjectRef, options: ReadOptions, operation?: OperationOptions): Promise<Page> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    return this.run(
      state,
      "read",
      async () => {
        const coll = this.collection(state, target);
        const shape = await this.shape(state, target);
        await this.assertFields(coll, shape, [...(options.filters ?? []), ...(options.sort ?? [])].map((x) => x.field));
        const offset = parseCursor(options.cursor);
        const limit = Math.min(Math.max(1, Math.floor(options.limit)), MAX_PAGE_SIZE);
        const sort: Sort = {};
        for (const s of options.sort ?? []) (sort as Record<string, 1 | -1>)[s.field] = s.direction === "desc" ? -1 : 1;
        // _id last, so documents that tie keep a fixed order across pages.
        if (!("_id" in (sort as object))) (sort as Record<string, 1>)["_id"] = 1;
        const docs = await coll
          .find(filterOf(options.filters, shape.fields), { ...RAW_BSON, ...(signal ? { signal } : {}) })
          .sort(sort)
          .skip(offset)
          .limit(limit + 1)
          .toArray();
        const kept = docs.slice(0, limit);
        const page: Page = { records: kept.map(toRecord), fields: mergeFields(shape.fields, inferFields(kept)) };
        if (docs.length > limit) page.nextCursor = String(offset + limit);
        return page;
      },
      signal,
    );
  }

  async insert(target: ObjectRef, records: DataRecord[]): Promise<WriteResult> {
    const state = this.connected();
    this.assertWritable(state);
    if (records.length === 0) return { affected: 0 };
    return this.run(state, "write", async () => {
      const coll = this.collection(state, target);
      const shape = await this.shape(state, target);
      const docs = records.map((r) => toDocument(r, shape.fields));
      const result = await coll.insertMany(docs, { ordered: true });
      this.forget(state, target);
      return { affected: result.insertedCount };
    });
  }

  async getDocument(target: ObjectRef, key: RecordKey): Promise<DataRecord> {
    const state = this.connected();
    return this.run(state, "read", async () => {
      const shape = await this.shape(state, target);
      const doc = await this.collection(state, target).findOne(keyFilter(key, shape.fields), RAW_BSON);
      if (!doc) throw gone();
      return toDocumentJson(doc);
    });
  }

  async replaceDocument(target: ObjectRef, key: RecordKey, document: DataRecord): Promise<WriteResult> {
    const state = this.connected();
    this.assertWritable(state);
    const next = fromDocumentJson(document);
    return this.run(state, "write", async () => {
      const coll = this.collection(state, target);
      const shape = await this.shape(state, target);
      const filter = keyFilter(key, shape.fields);
      const before = await coll.findOne(filter, RAW_BSON);
      if (!before) throw gone();
      if (!Object.hasOwn(next, "_id")) next["_id"] = before["_id"];
      else if (!sameId(next["_id"], before["_id"])) {
        throw new TesseraError("invalid-input", "A document's _id can't be changed. To copy it under a new _id, insert a new document instead.");
      }
      keepNumberTypes(next, before);
      const result = await coll.replaceOne(filter, next);
      this.forget(state, target);
      if (result.matchedCount === 0) throw gone();
      return { affected: result.matchedCount };
    });
  }

  async insertDocument(target: ObjectRef, document: DataRecord): Promise<RecordKey> {
    const state = this.connected();
    this.assertWritable(state);
    const doc = fromDocumentJson(document);
    return this.run(state, "write", async () => {
      const result = await this.collection(state, target).insertOne(doc);
      this.forget(state, target);
      return { _id: toCell(result.insertedId) };
    });
  }

  async update(target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult> {
    const state = this.connected();
    this.assertWritable(state);
    return this.run(state, "write", async () => {
      const coll = this.collection(state, target);
      const shape = await this.shape(state, target);
      if (Object.keys(changes).length === 0) return { affected: 0 };
      const result = await coll.updateOne(keyFilter(key, shape.fields), { $set: toDocument(changes, shape.fields) });
      this.forget(state, target);
      return { affected: result.matchedCount };
    });
  }

  async delete(target: ObjectRef, keys: RecordKey[]): Promise<WriteResult> {
    const state = this.connected();
    this.assertWritable(state);
    if (keys.length === 0) return { affected: 0 };
    return this.run(state, "write", async () => {
      const coll = this.collection(state, target);
      const shape = await this.shape(state, target);
      let deleted = 0;
      for (let i = 0; i < keys.length; i += DELETE_BATCH) {
        const filters = keys.slice(i, i + DELETE_BATCH).map((k) => keyFilter(k, shape.fields));
        deleted += (await coll.deleteMany(filters.length === 1 ? filters[0]! : { $or: filters })).deletedCount;
      }
      return { affected: deleted };
    });
  }

  /** The shell commands staged edits become, in the order the app applies them. */
  async previewChanges(target: ObjectRef, changes: ChangeSet): Promise<string[]> {
    const state = this.connected();
    return this.run(state, "read", async () => {
      const shape = await this.shape(state, target);
      const [database, collection] = splitTarget(target);
      const coll = `db.getSiblingDB(${JSON.stringify(database)}).getCollection(${JSON.stringify(collection)})`;
      return [
        ...(changes.deletes ?? []).map((k) => `${coll}.deleteOne(${shellLiteral(keyFilter(k, shape.fields))})`),
        ...(changes.updates ?? [])
          .filter((u) => Object.keys(u.changes).length > 0)
          .map((u) => `${coll}.updateOne(${shellLiteral(keyFilter(u.key, shape.fields))}, ${shellLiteral({ $set: toDocument(u.changes, shape.fields) })})`),
        ...(changes.inserts ?? []).map((r) => `${coll}.insertOne(${shellLiteral(toDocument(r, shape.fields))})`),
      ];
    });
  }

  analyzeQuery(text: string): StatementAnalysis[] {
    return analyzeMongoShell(text);
  }

  /**
   * Reads a collection, or a find() or aggregate() statement, through a
   * cursor. Other statements return little, so they run as in the query
   * editor and come as one batch. The first batch's fields include the
   * collection's sampled fields, so columns don't depend on which documents
   * come first.
   */
  async *stream(source: StreamSource, operation?: OperationOptions): AsyncGenerator<RecordBatch> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const ctx = context(state.settings, source.kind === "read" ? "read" : "query");
    try {
      let cursor: AbstractCursor<Document> | undefined;
      let known: FieldInfo[] = [];
      if (source.kind === "read") {
        const coll = this.collection(state, source.target);
        const shape = await this.shape(state, source.target);
        await this.assertFields(coll, shape, [...(source.filters ?? []), ...(source.sort ?? [])].map((x) => x.field));
        // Documents come in the collection's own order unless the grid sorts them: sorting a whole collection just to export it is slow.
        const find = coll.find(filterOf(source.filters, shape.fields), { ...RAW_BSON, ...(signal ? { signal } : {}) });
        if (source.sort?.length) find.sort(Object.fromEntries(source.sort.map((x) => [x.field, x.direction === "desc" ? -1 : 1])) as Sort);
        cursor = find;
        known = shape.fields;
      } else {
        const [statement] = parseMongoShell(source.text);
        if (!statement) return;
        const session: ShellSession = { client: state.client, database: state.queryDatabase, readOnly: state.settings.readOnly, connectionName: state.config.name, maxRows: MAX_QUERY_ROWS };
        cursor = statementCursor(statement, session, signal);
        if (!cursor) {
          const result = await runStatement(statement, session, signal);
          yield { fields: result.fields, records: result.records };
          return;
        }
      }
      cursor.batchSize(STREAM_BATCH);
      try {
        let docs: Document[] = [];
        let first = true;
        const batch = (): RecordBatch => {
          const fields = inferFields(docs).map((f) => ({ ...f, nullable: true }));
          const out = { fields: first ? mergeFields(known, fields) : fields, records: docs.map(toRecord) };
          first = false;
          docs = [];
          return out;
        };
        for await (const doc of cursor) {
          docs.push(doc);
          if (docs.length >= STREAM_BATCH) yield batch();
        }
        // An empty result still says what its columns are.
        if (docs.length > 0 || first) yield batch();
      } finally {
        await cursor.close().catch(() => undefined);
      }
    } catch (err) {
      if (signal?.aborted) throw new CancelledError();
      throw mapMongoError(err, ctx);
    }
  }

  async runQuery(text: string, operation?: OperationOptions): Promise<ResultSet> {
    const state = this.connected();
    const signal = operation?.signal;
    throwIfCancelled(signal);
    const started = performance.now();
    const session: ShellSession = {
      client: state.client,
      database: state.queryDatabase,
      readOnly: state.settings.readOnly,
      connectionName: state.config.name,
      maxRows: MAX_QUERY_ROWS,
    };
    const results: StatementResult[] = [];
    try {
      for (const statement of parseMongoShell(text)) {
        results.push(await abortable(runStatement(statement, session, signal), signal));
      }
    } catch (err) {
      if (signal?.aborted) throw new CancelledError();
      throw mapMongoError(err, context(state.settings, "query"));
    } finally {
      // `use` lasts for later runs too, as in the shell.
      state.queryDatabase = session.database;
      state.shapes.clear();
    }
    return { results, durationMs: Math.round(performance.now() - started) };
  }

  // --- internals ---

  private connected(): State {
    if (!this.state) throw new TesseraError("not-connected", "Not connected.");
    return this.state;
  }

  private assertWritable(state: State): void {
    if (state.settings.readOnly) throw new ReadOnlyConnectionError(state.config.name);
  }

  private async run<T>(state: State, operation: ErrorContext["operation"], work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    try {
      return await abortable(work(), signal);
    } catch (err) {
      if (signal?.aborted) throw new CancelledError();
      throw mapMongoError(err, context(state.settings, operation));
    }
  }

  private collection(state: State, target: ObjectRef): Collection {
    const [database, collection] = splitTarget(target);
    return state.client.db(database).collection(collection);
  }

  /** The collection's kind and fields, inferred from a sample (cached briefly for paging). */
  private async shape(state: State, target: ObjectRef, fresh = false): Promise<Shape> {
    const id = JSON.stringify(target.path);
    const cached = state.shapes.get(id);
    if (cached && !fresh && Date.now() - cached.at < SHAPE_TTL_MS) return cached;
    const [database, collection] = splitTarget(target);
    const db = state.client.db(database);
    const [info] = await db.listCollections({ name: collection }, { nameOnly: true }).toArray();
    if (!info) throw new TesseraError("not-found", `"${database}.${collection}" doesn't exist.`);
    const kind = info.type === "view" ? "view" : "collection";
    const coll = db.collection(collection);
    // Small collections are read whole, so the shape is exact; larger ones are sampled at random.
    const count = kind === "view" ? 0 : await coll.estimatedDocumentCount();
    const docs =
      kind === "collection" && count > SAMPLE_SIZE
        ? await coll.aggregate([{ $sample: { size: SAMPLE_SIZE } }], RAW_BSON).toArray()
        : await coll.find({}, RAW_BSON).limit(SAMPLE_SIZE).toArray();
    const fields = inferFields(docs);
    if (!fields.some((f) => f.name === "_id")) fields.unshift({ name: "_id", type: "objectId", nullable: false, isPrimaryKey: true });
    const shape: Shape = { kind, fields, at: Date.now() };
    state.shapes.set(id, shape);
    return shape;
  }

  private forget(state: State, target: ObjectRef): void {
    state.shapes.delete(JSON.stringify(target.path));
  }

  /** Fields used in filters and sorts must exist in some document (`invalid-input` otherwise). */
  private async assertFields(coll: Collection, shape: Shape, names: string[]): Promise<void> {
    for (const name of new Set(names)) {
      assertFieldName(name);
      if (shape.fields.some((f) => f.name === name)) continue;
      // Not in the sample: it may still be in a document that wasn't sampled.
      if (await coll.findOne({ [name]: { $exists: true } }, { projection: { _id: 1 } })) continue;
      throw new TesseraError("invalid-input", `No document in ${coll.collectionName} has a field "${name}".`);
    }
  }
}

const factory: AdapterFactory = {
  engine: "mongodb",
  displayName: "MongoDB",
  capabilities,
  connectionFields,
  usesPassword: true,
  tunnelTarget: (config) => serverOf(parseSettings(config)),
  isLocal: (config) => localWhen(() => allLoopback(serverHosts(parseSettings(config)))),
  create: () => new MongoAdapter(),
};
export default factory;

// --- helpers ---

const gone = () => new TesseraError("not-found", "This document no longer exists. It may have been deleted elsewhere; reload and try again.");

function context(settings: MongoSettings, operation: ErrorContext["operation"], tls?: boolean): ErrorContext {
  return { operation, server: describeServer(settings), user: settings.user, tls };
}

/** Rejects as soon as `signal` aborts; the driver closes the connection, which stops the operation on the server. */
function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CancelledError());
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function splitTarget(target: ObjectRef): [database: string, collection: string] {
  const [database, collection, ...rest] = target.path;
  if (!database || !collection || rest.length > 0 || (target.kind !== "collection" && target.kind !== "view" && target.kind !== "table")) {
    throw new TesseraError("invalid-input", "Expected a collection path: database, collection.");
  }
  return [database, collection];
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new TesseraError("invalid-input", "Invalid page cursor.");
  return offset;
}

const typeOf = (fields: readonly FieldInfo[], name: string) => fields.find((f) => f.name === name)?.type;

/** A grid record as a document, each value converted by its field's type. */
function toDocument(record: DataRecord, fields: readonly FieldInfo[]): Document {
  const out: Document = {};
  for (const [k, v] of Object.entries(record)) {
    assertFieldName(k);
    Object.defineProperty(out, k, { value: fromCell(k, typeOf(fields, k), v), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function keyFilter(key: RecordKey, fields: readonly FieldInfo[]): Document {
  const entries = Object.entries(key);
  if (entries.length === 0) throw new TesseraError("invalid-input", "A record key can't be empty.");
  return Object.fromEntries(
    entries.map(([k, v]) => {
      assertFieldName(k);
      return [k, keyMatch(k, typeOf(fields, k), v)];
    }),
  );
}

/** The grid's filters as a MongoDB query. */
export function filterOf(filters: readonly Filter[] | undefined, fields: readonly FieldInfo[]): MongoFilter<Document> {
  if (!filters?.length) return {};
  const parts = filters.map((f): Document => {
    assertFieldName(f.field);
    const value = () => (f.value === null || f.value === undefined ? null : literalValue(f.field, typeOf(fields, f.field), f.value));
    switch (f.op) {
      case "eq":
        return { [f.field]: f.field === "_id" ? keyMatch(f.field, typeOf(fields, f.field), f.value) : value() };
      case "neq":
        return { [f.field]: { $ne: value() } };
      case "lt":
        return { [f.field]: { $lt: value() } };
      case "lte":
        return { [f.field]: { $lte: value() } };
      case "gt":
        return { [f.field]: { $gt: value() } };
      case "gte":
        return { [f.field]: { $gte: value() } };
      case "contains":
        // Matches numbers, ObjectIds and dates by their text too, not only strings.
        return {
          $expr: {
            $regexMatch: {
              input: { $convert: { input: `$${f.field}`, to: "string", onError: "", onNull: "" } },
              regex: escapeRegex(String(f.value ?? "")),
              options: "i",
            },
          },
        };
      case "isNull":
        return { [f.field]: null };
      case "notNull":
        return { [f.field]: { $ne: null } };
    }
  });
  return parts.length === 1 ? parts[0]! : { $and: parts };
}

/** The sampled fields, plus any the page has that the sample missed. */
function mergeFields(shape: FieldInfo[], page: FieldInfo[]): FieldInfo[] {
  const known = new Set(shape.map((f) => f.name));
  return [...shape, ...page.filter((f) => !known.has(f.name)).map((f) => ({ ...f, nullable: true }))];
}
