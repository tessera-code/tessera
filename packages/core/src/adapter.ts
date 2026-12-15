import type { ConnectionConfig, EngineId } from "./connection.js";
import type {
  ChangeSet,
  ChangeSetResult,
  DataRecord,
  Namespace,
  ObjectInfo,
  ObjectRef,
  Page,
  ReadOptions,
  RecordBatch,
  RecordKey,
  ResultSet,
  StreamSource,
  WriteResult,
} from "./data.js";
import type { ColumnKind, NewColumn } from "./create-table.js";
import type { KeyEntry, KeyInput } from "./key-value.js";
import type { MigrationScript, SchemaDiff, SchemaSnapshot, SchemaTable, SchemaView } from "./schema.js";

/** What an engine supports. The UI reads this to pick its views and enable actions. */
export interface AdapterCapabilities {
  model: "relational" | "document" | "key-value" | "wide-column";
  queryLanguage: "sql" | "mongo" | "redis" | "cql" | "partiql";
  transactions: boolean;
  schemas: boolean;
  /** Whole documents can be read and written as Extended JSON (getDocument, replaceDocument, insertDocument). */
  documentEditing?: boolean;
  /** Whole keys of any type can be read and written by name (getKey, putKey): key-value stores. */
  keyEditing?: boolean;
  /** Every record of a table or query can be read in batches, for export (stream). */
  streaming?: boolean;
  /** Schemas can be compared, and a script made to sync them (readSchema, objectDdl, migrationScript). */
  schemaCompare?: boolean;
  /**
   * New tables (or collections) can be made, for imports (createTable).
   * `types` is the type a new column of each kind gets unless the user picks
   * another; document stores have none, since their fields have no type.
   */
  tableCreation?: { types?: Record<ColumnKind, string> };
}

/** A TCP address. */
export interface Endpoint {
  host: string;
  port: number;
}

export interface ConnectOptions {
  /**
   * Open the connection's socket to this address instead of the server's
   * own: the local end of an SSH tunnel to the address the factory's
   * `tunnelTarget` returned. Everything else, such as checking a TLS
   * certificate against the server's host name, stays as it would be.
   */
  via?: Endpoint;
}

/** Options for operations that may run long. Adapters should stop work when `signal` aborts. */
export interface OperationOptions {
  signal?: AbortSignal;
}

/**
 * The contract every database adapter implements. The UI and core only ever
 * talk to databases through it, so adding an engine means adding one adapter
 * package (packages/adapters/<engine>) and nothing else.
 *
 * Adapters run in Electron's main process, never in the renderer.
 *
 * Errors: throw `TesseraError` (see errors.ts) with a message a user can act
 * on. `fromNetworkError` covers the common network failures.
 */
export interface DatabaseAdapter {
  readonly engine: EngineId;
  readonly capabilities: AdapterCapabilities;

  /**
   * `secret` is the password read from the OS keychain, if the connection has
   * one. `options.via` is only given to adapters whose factory has `tunnelTarget`.
   */
  connect(config: ConnectionConfig, secret?: string, options?: ConnectOptions): Promise<void>;
  disconnect(): Promise<void>;
  /** A cheap round trip, used by "Test connection" and to detect dropped connections. */
  ping(): Promise<void>;

  /** Children of `parent`, or the top level when it is omitted. */
  listNamespaces(parent?: ObjectRef): Promise<Namespace[]>;
  describe(target: ObjectRef): Promise<ObjectInfo>;

  read(target: ObjectRef, options: ReadOptions, operation?: OperationOptions): Promise<Page>;
  insert(target: ObjectRef, records: DataRecord[]): Promise<WriteResult>;
  update(target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult>;
  delete(target: ObjectRef, keys: RecordKey[]): Promise<WriteResult>;

  /** Runs text in the engine's own query language (SQL, a Mongo shell command, a Redis command, …). */
  runQuery(text: string, operation?: OperationOptions): Promise<ResultSet>;

  /**
   * For export: every record of `source`, in order, in batches of about a
   * thousand. Unlike `read` and `runQuery` there is no page or row cap, and
   * memory use stays flat however many records there are. Values are
   * converted as `read` converts them. A result with no records still
   * yields one empty batch, so its fields are known.
   *
   * A query source is one statement that reads data (the session manager
   * checks), run on a pooled connection, not the query editor's. Breaking off
   * the iteration, or aborting `signal`, stops the statement and frees its
   * connection. Present exactly when `capabilities.streaming` is true;
   * without it, tables are exported page by page through `read`, and query
   * results only as far as `runQuery` returned them.
   */
  stream?(source: StreamSource, operation?: OperationOptions): AsyncIterable<RecordBatch>;

  /**
   * Applies all changes in one transaction: either all of them happen or none
   * do. Required when `capabilities.transactions` is true, absent otherwise.
   */
  applyChanges?(target: ObjectRef, changes: ChangeSet): Promise<ChangeSetResult>;

  /**
   * The statements `applyChanges` would run for `changes`, in order, for the
   * user to review before applying. Values appear inline for reading; they are
   * still sent as parameters when applied. Must not change any data. Optional:
   * without it the UI lists the changes itself.
   */
  previewChanges?(target: ObjectRef, changes: ChangeSet): Promise<string[]>;

  /**
   * Splits query text into statements and says what each one does, so the
   * app can keep read-only connections read-only and ask before destructive
   * statements. Optional, but without it read-only connections can't use
   * the query editor. SQL adapters can use `analyzeSql`.
   */
  analyzeQuery?(text: string): StatementAnalysis[];

  /**
   * Document databases, for the document editor: one document as relaxed
   * Extended JSON (`{ "$oid": "…" }`, `{ "$date": "…" }`), which keeps every
   * type, unlike the grid's values. Throws `not-found` when it is gone.
   * Present exactly when `capabilities.documentEditing` is true.
   */
  getDocument?(target: ObjectRef, key: RecordKey): Promise<DataRecord>;
  /**
   * Replaces a whole document (fields left out are removed). The key may be
   * left out of `document`; changing it is refused.
   */
  replaceDocument?(target: ObjectRef, key: RecordKey, document: DataRecord): Promise<WriteResult>;
  /** Inserts a document given as Extended JSON, returning its key (as the grid shows it). */
  insertDocument?(target: ObjectRef, document: DataRecord): Promise<RecordKey>;

  /**
   * Key-value stores, for the key editor: one whole key (its type, value and
   * expiry). `key` identifies it as the grid does in `target`. Throws
   * `not-found` when it is gone. Present exactly when `capabilities.keyEditing` is true.
   */
  getKey?(target: ObjectRef, key: RecordKey): Promise<KeyEntry>;
  /**
   * Writes a key from the key editor. Without `key`, creates `entry.name`
   * (`constraint-violation` if it exists). With it, replaces that key's
   * value, renaming it when `entry.name` differs. Returns the key as the
   * grid identifies it in `target`, or undefined when the key isn't in `target`.
   */
  putKey?(target: ObjectRef, key: RecordKey | undefined, entry: KeyInput): Promise<RecordKey | undefined>;

  /**
   * Schema compare: the structure of `schema` (a schema, or a database on
   * engines without schemas), written relative to it (see `SchemaSnapshot`).
   * Throws `not-found` when it doesn't exist. Present exactly when
   * `capabilities.schemaCompare` is true, as are `objectDdl` and `migrationScript`.
   */
  readSchema?(schema: ObjectRef, operation?: OperationOptions): Promise<SchemaSnapshot>;
  /** The DDL that creates one object, to show two versions of it side by side. Needs no connection. */
  objectDdl?(object: { table: SchemaTable } | { view: SchemaView }): string;
  /**
   * The statements that make `schema` match the diff's source, for the user
   * to review and run. Runs nothing itself and needs no connection.
   */
  migrationScript?(diff: SchemaDiff, schema: ObjectRef): MigrationScript;

  /**
   * Imports: makes an empty table called `name` in `parent` (a schema, or a
   * database on engines without schemas; for SQLite, the root, path []), and
   * returns its ref. Every column allows nulls and there is no primary key.
   * Document stores make a collection and ignore `columns`. Throws
   * `invalid-input` for a bad name or type (see `createTableStatement`).
   * Present exactly when `capabilities.tableCreation` is.
   */
  createTable?(parent: ObjectRef, name: string, columns: NewColumn[]): Promise<ObjectRef>;
}

/** One statement of a query, as `analyzeQuery` sees it. */
export interface StatementAnalysis {
  text: string;
  /** The statement's command word, e.g. SELECT, DELETE, deleteMany. */
  command: string;
  /** `control`: transactions and session settings, allowed on read-only connections. */
  kind: "read" | "write" | "control";
  /** Why it can destroy data, when it can (e.g. DELETE without WHERE). The user must confirm first. */
  destructive?: string;
  /**
   * The paid functionality it uses, when it does (ADR 0002), as a sentence start such as
   * "Creating tables and other objects" (see `PAID_STATEMENTS`). Remote databases need a
   * licence for it.
   */
  paid?: string;
}

/** What `StatementAnalysis.paid` names. */
export const PAID_STATEMENTS = {
  objects: "Creating tables and other objects",
  users: "Managing users and permissions",
  backup: "Backup and restore",
  replication: "Replication",
} as const;

interface FieldBase {
  /** The key in `ConnectionConfig.options`. */
  key: string;
  label: string;
  /** One short sentence shown under the field. */
  help?: string;
  required?: boolean;
}

/**
 * One field of an engine's connection form. The UI draws the form from these,
 * so a new adapter gets a working form without UI changes. A field left empty
 * is left out of `options`, so the adapter's own default applies; describe
 * that default in `placeholder` (or as a choice labelled e.g. "Automatic").
 */
export type ConnectionField =
  | (FieldBase & {
      kind: "text";
      placeholder?: string;
      /** A connection string, which must not hold a password (user:password@): passwords belong in the keychain. The form refuses one. */
      rejectsPassword?: boolean;
    })
  | (FieldBase & { kind: "number"; placeholder?: string; min?: number; max?: number })
  | (FieldBase & { kind: "boolean" })
  | (FieldBase & {
      /** A local file path, chosen with the system's file picker (or typed). */
      kind: "file";
      placeholder?: string;
      /** File types the picker offers, e.g. `{ name: "SQLite databases", extensions: ["db"] }`; `*` matches any. */
      filters?: { name: string; extensions: string[] }[];
      /** Also offer creating a new, empty file. */
      allowCreate?: boolean;
    })
  | (FieldBase & {
      kind: "select";
      /** A choice with value "" means "not set"; put the adapter's default first. */
      choices: { value: string; label: string }[];
    });

/** Creates an unconnected adapter. Each adapter package default-exports one of these. */
export interface AdapterFactory {
  engine: EngineId;
  displayName: string;
  capabilities: AdapterCapabilities;
  /** The connection form, in display order. The password field is separate (see `usesPassword`). */
  connectionFields: ConnectionField[];
  /** Whether connecting can take a password, which is kept in the OS keychain. */
  usesPassword: boolean;
  /**
   * For SSH tunnels: the one server these settings connect to, which the
   * tunnel forwards a local port to (see `ConnectOptions.via`). Throws
   * `invalid-input` when they can't go through a tunnel, e.g. a connection
   * string naming several hosts. Engines without it don't offer tunnels.
   */
  tunnelTarget?(config: ConnectionConfig): Endpoint;
  /**
   * Whether these settings reach a database on this computer: a file database, or servers
   * that are all loopback addresses (see `isLoopbackHost`). Licensing makes everything free
   * on local databases (ADR 0002). Must not throw: settings it can't read count as remote.
   * The app treats connections through an SSH tunnel as remote whatever this says.
   * Engines without it are always remote.
   */
  isLocal?(config: ConnectionConfig): boolean;
  create(): DatabaseAdapter;
}
