/** A database, schema, collection, keyspace or table: anything the navigator tree shows. */
export interface ObjectRef {
  /** Path from the root, e.g. ["appdb", "public", "users"] or ["shop", "orders"]. */
  path: string[];
  kind: "database" | "schema" | "table" | "view" | "collection" | "keyspace" | "keyPattern";
}

export interface Namespace extends ObjectRef {
  /** True when the navigator can expand this node to list its children. */
  hasChildren: boolean;
}

export interface FieldInfo {
  name: string;
  /** The engine's own type name (e.g. "varchar(255)", "ObjectId", "string"). */
  type: string;
  nullable: boolean;
  isPrimaryKey: boolean;
}

export interface ObjectInfo {
  ref: ObjectRef;
  /** Known columns. For schemaless stores, fields inferred from a sample of documents. */
  fields: FieldInfo[];
  /** Fields that identify one record (primary key columns, `_id`, the Redis key, …). */
  keyFields: string[];
  approximateCount?: number;
  /** Indexes, for engines that have them. */
  indexes?: IndexInfo[];
  /** Foreign keys of a table, for engines that have them. */
  foreignKeys?: ForeignKeyInfo[];
}

/** A foreign key: `fields` of this table hold values of `referencedFields` in `references`. */
export interface ForeignKeyInfo {
  /** The constraint's name; engines that don't name them get one made up. */
  name: string;
  fields: string[];
  /** The table referred to, as the navigator names it. It may be the same table. */
  references: ObjectRef;
  /** Columns of the referred table, one for each of `fields`. */
  referencedFields: string[];
}

export interface IndexInfo {
  name: string;
  /** Indexed fields in order; expressions appear as the engine shows them. */
  fields: string[];
  unique: boolean;
  primary: boolean;
}

/**
 * One row, document or value. Values are JSON-compatible after the adapter
 * converts them: no Date, Buffer or BigInt. Integers and floats that fit in a
 * double come back as numbers.
 */
export type DataRecord = Record<string, unknown>;

/** Identifies one record: primary-key values by field name. */
export type RecordKey = Record<string, unknown>;

/**
 * `contains` is a case-insensitive substring match on every engine.
 * `isNull` / `notNull` ignore `value`.
 */
export interface Filter {
  field: string;
  op: "eq" | "neq" | "lt" | "lte" | "gt" | "gte" | "contains" | "isNull" | "notNull";
  value?: unknown;
}

export interface ReadOptions {
  filters?: Filter[];
  sort?: { field: string; direction: "asc" | "desc" }[];
  /** Page size; adapters cap it so a single read can't load a whole table. */
  limit: number;
  /** Opaque continuation token from the previous page, or undefined for the first page. */
  cursor?: string;
}

export interface Page {
  records: DataRecord[];
  fields: FieldInfo[];
  /** Present when there is another page. */
  nextCursor?: string;
}

export interface WriteResult {
  affected: number;
}

export interface ResultSet {
  /** One entry per statement that returned rows, plus affected counts for the rest. */
  results: StatementResult[];
  durationMs: number;
}

export interface StatementResult {
  fields: FieldInfo[];
  records: DataRecord[];
  affected?: number;
  /** True when the statement returned more rows than the adapter keeps; `records` holds the first ones. */
  truncated?: boolean;
  /** A short remark shown with the result, e.g. SCAN's next cursor. */
  note?: string;
}

/**
 * Several edits to one table, applied together by `applyChanges`: deletes
 * first, then updates, then inserts (so a deleted key can be inserted again).
 */
export interface ChangeSet {
  deletes?: RecordKey[];
  updates?: { key: RecordKey; changes: DataRecord }[];
  inserts?: DataRecord[];
}

export interface ChangeSetResult {
  deleted: number;
  updated: number;
  inserted: number;
}

/**
 * What `DatabaseAdapter.stream` reads: a table's records, filtered and
 * sorted as `read` would, or the records of one query statement.
 */
export type StreamSource =
  | { kind: "read"; target: ObjectRef; filters?: Filter[]; sort?: ReadOptions["sort"] }
  | { kind: "query"; text: string };

/**
 * Consecutive records from `stream`. `fields` describes these records; in
 * schemaless stores it can differ from one batch to the next.
 */
export interface RecordBatch {
  fields: FieldInfo[];
  records: DataRecord[];
}
