import {
  Binary,
  BSONRegExp,
  Decimal128,
  Double,
  Int32,
  Long,
  MaxKey,
  MinKey,
  ObjectId,
  Timestamp,
  UUID,
  type AbstractCursor,
  type Collection,
  type Db,
  type Document,
  type FindCursor,
  type MongoClient,
} from "mongodb";
import {
  analyzeMongoShell,
  ReadOnlyConnectionError,
  ShellCall,
  ShellRegex,
  ShellSyntaxError,
  TesseraError,
  throwIfCancelled,
  type ShellStatement,
  type ShellStep,
  type ShellValue,
  type StatementResult,
} from "@tessera/core";
import { inferFields, toCell, toRecord } from "./values.js";

/** Read options that keep every BSON type as it is (Int32 vs Double, Long), so values convert exactly. */
export const RAW_BSON = { promoteValues: false, promoteLongs: false, promoteBuffers: false, bsonRegExp: true } as const;

/** Turns a parsed shell value into BSON: ObjectId("…") into an ObjectId, and so on. */
export function toBson(value: ShellValue): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(toBson);
  if (value instanceof ShellRegex) return new BSONRegExp(value.pattern, value.flags.replace(/[gy]/g, ""));
  if (value instanceof ShellCall) return construct(value);
  const out: Document = {};
  for (const [k, v] of Object.entries(value)) Object.defineProperty(out, k, { value: toBson(v), enumerable: true, writable: true, configurable: true });
  return out;
}

function construct({ name, args }: ShellCall): unknown {
  const [a, b] = args;
  const text = (v: ShellValue | undefined) => (v === undefined || v === null ? "" : String(v));
  try {
    switch (name) {
      case "ObjectId":
        return a === undefined ? new ObjectId() : new ObjectId(text(a));
      case "ISODate":
      case "Date": {
        const d = a === undefined ? new Date() : new Date(typeof a === "number" ? a : text(a));
        if (Number.isNaN(d.getTime())) throw new Error("invalid date");
        return d;
      }
      case "NumberLong":
      case "Long":
        return Long.fromString(text(a));
      case "NumberInt":
      case "Int32":
        return new Int32(Number(a));
      case "Double":
        return new Double(Number(a));
      case "NumberDecimal":
      case "Decimal128":
        return Decimal128.fromString(text(a));
      case "UUID":
        return a === undefined ? new UUID() : new UUID(text(a));
      case "BinData":
        return new Binary(Buffer.from(text(b), "base64"), Number(a));
      case "HexData":
        return new Binary(Buffer.from(text(b), "hex"), Number(a));
      case "Timestamp":
        return typeof a === "object" && a !== null && !Array.isArray(a)
          ? new Timestamp({ t: Number((a as Record<string, ShellValue>)["t"]), i: Number((a as Record<string, ShellValue>)["i"]) })
          : new Timestamp({ t: Number(a ?? 0), i: Number(b ?? 0) });
      case "MinKey":
        return new MinKey();
      case "MaxKey":
        return new MaxKey();
      case "RegExp":
        return new BSONRegExp(text(a), text(b).replace(/[gy]/g, ""));
    }
  } catch (err) {
    throw new ShellSyntaxError(`${name}(${args.map((x) => JSON.stringify(x)).join(", ")}) isn't valid: ${(err as Error).message}`);
  }
  throw new ShellSyntaxError(`${name}() isn't supported. Values can use ObjectId, ISODate, NumberLong, NumberInt, NumberDecimal, UUID, BinData, Timestamp, MinKey and MaxKey.`);
}

const asDoc = (v: ShellValue | undefined): Document => (v === undefined ? {} : (toBson(v) as Document));

export interface ShellSession {
  client: MongoClient;
  /** The database `db` means; `use` changes it. */
  database: string;
  readOnly: boolean;
  connectionName: string;
  maxRows: number;
}

/** Documents as a result: rows with their fields, cut at `maxRows`. */
export function documentsResult(docs: Document[], maxRows: number): StatementResult {
  const kept = docs.slice(0, maxRows);
  return {
    fields: inferFields(kept).map((f) => ({ ...f, nullable: true })),
    records: kept.map(toRecord),
    ...(docs.length > maxRows ? { truncated: true } : {}),
  };
}

async function collect(cursor: AbstractCursor<Document>, maxRows: number): Promise<Document[]> {
  const docs: Document[] = [];
  try {
    for await (const doc of cursor) {
      docs.push(doc);
      if (docs.length > maxRows) break;
    }
  } finally {
    await cursor.close().catch(() => undefined);
  }
  return docs;
}

const one = (doc: Document | null | undefined, maxRows: number) => documentsResult(doc ? [doc] : [], maxRows);
const affected = (n: number | undefined): StatementResult => ({ fields: [], records: [], affected: n ?? 0 });

/**
 * Runs one statement. `use` changes `session.database` for the statements
 * after it. On read-only connections, statements that write are refused
 * here too, not only by the app.
 */
export async function runStatement(st: ShellStatement, session: ShellSession, signal?: AbortSignal): Promise<StatementResult> {
  throwIfCancelled(signal);
  if (session.readOnly && analyzeMongoShell(st.text)[0]?.kind === "write") {
    throw new ReadOnlyConnectionError(session.connectionName);
  }
  const max = session.maxRows;
  const read = { ...RAW_BSON, ...(signal ? { signal } : {}) };
  const db: Db = session.client.db(("database" in st && st.database) || session.database);

  switch (st.kind) {
    case "use":
      session.database = st.database;
      return documentsResult([{ database: st.database }], max);
    case "show": {
      const what = st.what.toLowerCase();
      if (what === "dbs" || what === "databases") {
        const { databases } = await session.client.db("admin").admin().listDatabases({ nameOnly: false, authorizedDatabases: true });
        return documentsResult(databases.map((d) => ({ name: d.name, sizeOnDisk: d.sizeOnDisk ?? null, empty: d.empty ?? null })), max);
      }
      if (what === "collections" || what === "tables") {
        const list = await db.listCollections({}, { nameOnly: true, ...(signal ? { signal } : {}) }).toArray();
        return documentsResult(list.map((c) => ({ name: c.name, type: c.type ?? "collection" })).sort((a, b) => a.name.localeCompare(b.name)), max);
      }
      throw new ShellSyntaxError(`"show ${st.what}" isn't supported. Use show dbs or show collections.`);
    }
    case "db":
      return runDbMethod(db, session, st.method, st.args, read);
    case "collection":
      return runCollectionMethod(db.collection(st.collection), st.method, st.args, st.chain, max, read);
  }
}

async function runDbMethod(db: Db, session: ShellSession, method: string, args: ShellValue[], read: Document): Promise<StatementResult> {
  const max = session.maxRows;
  switch (method) {
    case "runCommand":
      return one(await db.command(asDoc(args[0]), read), max);
    case "adminCommand":
      return one(await session.client.db("admin").command(asDoc(args[0]), read), max);
    case "getCollectionNames": {
      const list = await db.listCollections({}, { nameOnly: true }).toArray();
      return documentsResult(list.map((c) => ({ name: c.name })).sort((a, b) => a.name.localeCompare(b.name)), max);
    }
    case "getCollectionInfos":
    case "listCollections":
      return documentsResult(await db.listCollections(asDoc(args[0])).toArray(), max);
    case "aggregate":
      return documentsResult(await collect(db.aggregate(asDoc(args[0]) as unknown as Document[], { ...read, ...asDoc(args[1]) }), max), max);
    case "createCollection":
      await db.createCollection(String(args[0] ?? ""), asDoc(args[1]));
      return one({ ok: 1 }, max);
    case "dropDatabase":
      return one({ dropped: await db.dropDatabase() }, max);
    case "stats":
      return one(await db.command({ dbStats: 1 }, read), max);
    case "getName":
      return one({ name: db.databaseName }, max);
    case "version":
      return one({ version: (await db.admin().buildInfo())["version"] }, max);
  }
  throw new ShellSyntaxError(`db.${method}() isn't supported here. Most commands can run as db.runCommand({ … }).`);
}

const CURSOR_NOOPS = new Set(["toArray", "pretty", "itcount"]);

/** A find() statement's cursor with its chained steps applied, and the explain() verbosity if it asks for one. */
function findCursor(coll: Collection, args: ShellValue[], chain: ShellStep[], read: Document): { cursor: FindCursor<Document>; explain: unknown } {
  const [a, b] = args;
  const cursor = coll.find(asDoc(a), { ...read, ...(b === undefined ? {} : { projection: asDoc(b) }) });
  let explain: unknown;
  for (const step of chain) {
    const [x] = step.args;
    switch (step.method) {
      case "sort":
        cursor.sort(asDoc(x));
        break;
      case "limit":
        cursor.limit(Number(x));
        break;
      case "skip":
        cursor.skip(Number(x));
        break;
      case "project":
      case "projection":
        cursor.project(asDoc(x));
        break;
      case "hint":
        cursor.hint(typeof x === "string" ? x : asDoc(x));
        break;
      case "maxTimeMS":
        cursor.maxTimeMS(Number(x));
        break;
      case "collation":
        cursor.collation(asDoc(x) as never);
        break;
      case "batchSize":
        cursor.batchSize(Number(x));
        break;
      case "comment":
        cursor.comment(String(x));
        break;
      case "explain":
        explain = x ?? "queryPlanner";
        break;
      default:
        if (!CURSOR_NOOPS.has(step.method)) throw new ShellSyntaxError(`.${step.method}() isn't supported after find().`);
    }
  }
  return { cursor, explain };
}

/**
 * For export: the cursor a find() or aggregate() statement reads, so its
 * documents can be streamed without a row cap. Undefined for any other
 * statement, and for explain().
 */
export function statementCursor(st: ShellStatement, session: ShellSession, signal?: AbortSignal): AbstractCursor<Document> | undefined {
  const read = { ...RAW_BSON, ...(signal ? { signal } : {}) };
  const db: Db = session.client.db(("database" in st && st.database) || session.database);
  if (st.kind === "db" && st.method === "aggregate") return db.aggregate(asDoc(st.args[0]) as unknown as Document[], { ...read, ...asDoc(st.args[1]) });
  if (st.kind !== "collection") return undefined;
  const coll = db.collection(st.collection);
  if (st.method === "find") {
    const { cursor, explain } = findCursor(coll, st.args, st.chain, read);
    return explain === undefined ? cursor : undefined;
  }
  if (st.method === "aggregate" && st.chain.every((step) => CURSOR_NOOPS.has(step.method))) {
    return coll.aggregate((st.args[0] === undefined ? [] : toBson(st.args[0])) as Document[], { ...read, ...asDoc(st.args[1]) });
  }
  return undefined;
}

async function runCollectionMethod(
  coll: Collection,
  method: string,
  args: ShellValue[],
  chain: ShellStep[],
  max: number,
  read: Document,
): Promise<StatementResult> {
  const [a, b, c] = args;
  switch (method) {
    case "find": {
      const { cursor, explain } = findCursor(coll, args, chain, read);
      if (explain !== undefined) return one(await cursor.explain(explain as never), max);
      return documentsResult(await collect(cursor, max), max);
    }
    case "findOne":
      return one(await coll.findOne(asDoc(a), { ...read, ...(b === undefined ? {} : { projection: asDoc(b) }) }), max);
    case "aggregate": {
      const pipeline = (a === undefined ? [] : toBson(a)) as Document[];
      const cursor = coll.aggregate(pipeline, { ...read, ...asDoc(b) });
      const explain = chain.find((s) => s.method === "explain");
      for (const step of chain) {
        if (step.method !== "explain" && !CURSOR_NOOPS.has(step.method)) throw new ShellSyntaxError(`.${step.method}() isn't supported after aggregate().`);
      }
      if (explain) return one(await cursor.explain((explain.args[0] ?? "queryPlanner") as never), max);
      return documentsResult(await collect(cursor, max), max);
    }
    case "countDocuments":
    case "count":
      return one({ count: await coll.countDocuments(asDoc(a), { ...asDoc(b), ...(read["signal"] ? { signal: read["signal"] } : {}) }) }, max);
    case "estimatedDocumentCount":
      return one({ count: await coll.estimatedDocumentCount() }, max);
    case "distinct": {
      const field = String(a ?? "");
      const values = await coll.distinct(field, asDoc(b));
      return {
        fields: [{ name: field, type: inferFields(values.map((v) => ({ v })))[0]?.type ?? "null", nullable: true, isPrimaryKey: false }],
        records: values.slice(0, max).map((v) => ({ [field]: toCell(v) })),
        ...(values.length > max ? { truncated: true } : {}),
      };
    }
    case "insertOne":
      await coll.insertOne(asDoc(a), asDoc(b));
      return affected(1);
    case "insertMany": {
      const docs = toBson(a ?? []);
      if (!Array.isArray(docs)) throw new ShellSyntaxError("insertMany() takes an array of documents.");
      return affected((await coll.insertMany(docs as Document[], asDoc(b))).insertedCount);
    }
    case "updateOne":
    case "updateMany": {
      const update = toBson(b ?? {}) as Document | Document[];
      const res = method === "updateOne" ? await coll.updateOne(asDoc(a), update, asDoc(c)) : await coll.updateMany(asDoc(a), update, asDoc(c));
      return affected(res.modifiedCount + res.upsertedCount);
    }
    case "replaceOne": {
      const res = await coll.replaceOne(asDoc(a), asDoc(b), asDoc(c));
      return affected(res.modifiedCount + res.upsertedCount);
    }
    case "deleteOne":
      return affected((await coll.deleteOne(asDoc(a), asDoc(b))).deletedCount);
    case "deleteMany":
    case "remove":
      return affected((await coll.deleteMany(asDoc(a), asDoc(b))).deletedCount);
    case "findOneAndUpdate":
      return one(await coll.findOneAndUpdate(asDoc(a), toBson(b ?? {}) as Document, { ...asDoc(c), includeResultMetadata: false }), max);
    case "findOneAndReplace":
      return one(await coll.findOneAndReplace(asDoc(a), asDoc(b), { ...asDoc(c), includeResultMetadata: false }), max);
    case "findOneAndDelete":
      return one(await coll.findOneAndDelete(asDoc(a), { ...asDoc(b), includeResultMetadata: false }), max);
    case "getIndexes":
    case "listIndexes":
      return documentsResult(await coll.listIndexes().toArray(), max);
    case "createIndex":
      return one({ name: await coll.createIndex(asDoc(a) as never, asDoc(b)) }, max);
    case "dropIndex":
      await coll.dropIndex(typeof a === "string" ? a : (asDoc(a) as never));
      return one({ ok: 1 }, max);
    case "drop":
      return one({ dropped: await coll.drop() }, max);
  }
  throw new TesseraError("query-failed", `db.collection.${method}() isn't supported. Try find, aggregate, insertOne, updateMany, deleteOne or db.runCommand({ … }).`);
}
