import type {
  AdapterCapabilities,
  ChangeSet,
  ChangeSetResult,
  ColumnKind,
  ConnectionConfig,
  ConnectionField,
  DataRecord,
  DiffStatus,
  EngineId,
  ErrorCode,
  FieldInfo,
  Filter,
  HostKeyInfo,
  KeyEntry,
  KeyInput,
  Namespace,
  ObjectInfo,
  ObjectRef,
  Page,
  ReadOptions,
  RecordKey,
  ResultSet,
  WriteResult,
} from "@tessera/core";

/**
 * The typed contract between the renderer (UI) and the main process.
 * The renderer can only call what is listed here: preload exposes exactly
 * these functions as `window.tessera`, and main registers one handler each.
 * Main validates every argument; nothing from the renderer is trusted.
 *
 * Over IPC each call resolves to an `IpcResult` (see `TesseraBridge`), because
 * Electron drops custom error fields such as `code`. The renderer wraps the
 * bridge back into this throwing API with `unwrapBridge` (ipc-client.ts).
 */
export interface TesseraApi {
  app: {
    getInfo(): Promise<AppInfo>;
  };
  updates: {
    status(): Promise<UpdateStatus>;
    /** Checks GitHub Releases now. A newer version downloads in the background. */
    check(): Promise<UpdateStatus>;
    /** Saves the channel and checks it. */
    setChannel(channel: UpdateChannel): Promise<UpdateStatus>;
    /** Restarts into the downloaded update (state "ready"). */
    install(): Promise<void>;
  };
  licence: {
    status(): Promise<LicenceStatus>;
    /** Checks a pasted licence key and saves it. Fails with `invalid-input` saying what's wrong. */
    install(text: string): Promise<LicenceStatus>;
    /** Forgets the licence on this computer. */
    remove(): Promise<LicenceStatus>;
    /**
     * For paid features the UI builds itself, such as ER diagrams: fails with
     * `licence-required` unless the feature may be used on the connection.
     */
    requirePaid(connectionId: string, feature: PaidUiFeature): Promise<void>;
  };
  connections: {
    list(): Promise<ConnectionList>;
    create(input: ConnectionInput): Promise<ConnectionSummary>;
    /** Renaming or recolouring keeps an open session; any other change closes it. */
    update(id: string, patch: ConnectionPatch): Promise<ConnectionSummary>;
    /** Copies a connection, including its saved password, under a new name. */
    duplicate(id: string): Promise<ConnectionSummary>;
    /** Also closes the connection's session if it is open. */
    delete(id: string): Promise<void>;
  };
  files: {
    /** Asks the user to choose a file with the system's file picker. Null when they cancel. */
    choose(options: FilePickerOptions): Promise<string | null>;
    /**
     * Asks the user where to create a new, empty file, and creates it. A file
     * that already exists there is kept as it is (`existed`), never emptied.
     * Null when they cancel.
     */
    create(options: FilePickerOptions): Promise<CreatedFile | null>;
    /**
     * Asks where to save a picture (an ER diagram), suggesting `fileName` in
     * the Documents folder, and saves `data` there: SVG text, or PNG bytes.
     * The path saved to, or null when the user cancels.
     */
    saveImage(fileName: string, data: string | Uint8Array): Promise<string | null>;
  };
  db: {
    /** Engines this build supports. */
    engines(): Promise<EngineInfo[]>;
    /** Connects, pings and disconnects without saving anything. */
    testConnection(input: ConnectionTestInput): Promise<ConnectionTestResult>;
    /**
     * Connects a saved connection. Opening one that is already open returns its
     * session. `password` and `sshPassword` are used instead of the saved
     * ones, for connections that don't save them; they are not stored.
     */
    open(connectionId: string, password?: string, sshPassword?: string): Promise<SessionInfo>;
    close(connectionId: string): Promise<void>;
    ping(connectionId: string): Promise<void>;
    listNamespaces(connectionId: string, parent?: ObjectRef): Promise<Namespace[]>;
    describe(connectionId: string, target: ObjectRef): Promise<ObjectInfo>;
    /** Pass a fresh `requestId` (a UUID) to be able to `cancel` the call. */
    read(connectionId: string, target: ObjectRef, options: ReadOptions, requestId?: string): Promise<Page>;
    insert(connectionId: string, target: ObjectRef, records: DataRecord[]): Promise<WriteResult>;
    update(connectionId: string, target: ObjectRef, key: RecordKey, changes: DataRecord): Promise<WriteResult>;
    delete(connectionId: string, target: ObjectRef, keys: RecordKey[]): Promise<WriteResult>;
    /**
     * Runs query text. On read-only connections, statements that would change
     * data are refused (code `read-only`). Destructive statements (DELETE
     * without WHERE, DROP, TRUNCATE, …) fail with `confirmation-required`
     * until the user confirms and the call is repeated with `confirmed: true`.
     */
    runQuery(connectionId: string, text: string, requestId?: string, options?: RunQueryOptions): Promise<ResultSet>;
    /**
     * The statements applying `changes` would run, for review; `null` when the
     * engine can't show them (the UI then lists the changes itself).
     */
    previewChanges(connectionId: string, target: ObjectRef, changes: ChangeSet): Promise<string[] | null>;
    /**
     * Applies staged edits. Engines with transactions apply all or nothing and
     * throw on failure; others apply each change and report the ones that failed.
     */
    applyChanges(connectionId: string, target: ObjectRef, changes: ChangeSet): Promise<ApplyChangesResult>;
    /** Document databases: one whole document as Extended JSON (see `DatabaseAdapter.getDocument`). */
    getDocument(connectionId: string, target: ObjectRef, key: RecordKey): Promise<DataRecord>;
    /** Replaces a whole document; fields left out are removed. */
    replaceDocument(connectionId: string, target: ObjectRef, key: RecordKey, document: DataRecord): Promise<WriteResult>;
    /** Inserts a document given as Extended JSON; resolves to its key. */
    insertDocument(connectionId: string, target: ObjectRef, document: DataRecord): Promise<RecordKey>;
    /** Key-value stores: one whole key, for the key editor (see `DatabaseAdapter.getKey`). */
    getKey(connectionId: string, target: ObjectRef, key: RecordKey): Promise<KeyEntry>;
    /** Creates a key (`key` undefined) or rewrites one; resolves to its key in `target`, if it's there. */
    putKey(connectionId: string, target: ObjectRef, key: RecordKey | undefined, entry: KeyInput): Promise<RecordKey | undefined>;
    /** Stops a running `read` or `runQuery`; it then fails with code `cancelled`. */
    cancel(requestId: string): Promise<void>;
    /**
     * Compares two schemas of the same engine, which may be on different
     * connections, and makes the script that turns `target` into `source`.
     * Runs nothing: the user reviews the script and runs it in the query
     * editor. Engines whose capabilities include `schemaCompare` only.
     */
    compareSchemas(source: SchemaLocation, target: SchemaLocation): Promise<SchemaComparison>;
  };
  exports: {
    /**
     * Asks where to save (suggesting `request.fileName` with the format's
     * extension), then writes `request.source` there as CSV, Excel, JSON or
     * SQL INSERT statements, streaming it from the database so even millions
     * of rows use little memory. Progress arrives as
     * `onExportProgress` events with `request.requestId`. Resolves to null
     * when the user closes the save dialog. Until it finishes, the file is
     * written next to its destination under a temporary name, so a cancelled
     * or failed export never leaves a partial file in its place.
     */
    start(request: ExportRequest): Promise<ExportResult | null>;
    /** Stops a running export; `start` then fails with code `cancelled`. */
    cancel(requestId: string): Promise<void>;
    /** Shows a file `start` wrote, in the system's file manager. */
    reveal(path: string): Promise<void>;
  };
  imports: {
    /**
     * Asks the user to choose a CSV, Excel or JSON file, and previews it
     * read with default options. Null when they cancel. Only files chosen
     * here can be imported: the UI refers to one by its `fileId`.
     */
    choose(): Promise<ImportPreview | null>;
    /** Previews a chosen file again, read with other options (header row, separator, sheet). */
    preview(fileId: string, options: ImportFileOptions): Promise<ImportPreview>;
    /**
     * Imports a previewed file into a table (making it first, for a new one),
     * reading it as it was last previewed. Rows go in batches, each in a
     * transaction where the engine has them; when a row fails, the rows
     * before it stay in the table and the error says how many there are.
     * Progress arrives as `onImportProgress` events with `request.requestId`.
     */
    start(request: ImportRequest): Promise<ImportResult>;
    /** Stops a running import after its current batch; `start` then fails with code `cancelled`. */
    cancel(requestId: string): Promise<void>;
  };
  ssh: {
    /**
     * Trusts an SSH server's host key from a `host-key-unknown` or
     * `host-key-changed` error, after the user has checked its fingerprint.
     * Only a key the server actually offered can be trusted.
     */
    trustHostKey(key: HostKeyInfo): Promise<void>;
  };
}

/**
 * The licence entered on this computer (ADR 0002). `invalid`: a saved licence that no
 * longer verifies; it unlocks nothing.
 */
export type LicenceStatus =
  | { state: "none" }
  | { state: "valid"; id: string; email: string; name?: string; issuedAt: string }
  | { state: "invalid"; message: string };

/** Paid features drawn by the UI rather than run in main; see `licence.requirePaid`. */
export type PaidUiFeature = "er-diagrams";

/** Stable: normal releases. Beta: also GitHub pre-releases. */
export type UpdateChannel = "stable" | "beta";

export type UpdateState =
  /** Development builds and the like: `reason` says why. */
  | { state: "unsupported"; reason: string }
  | { state: "idle" }
  | { state: "checking" }
  | { state: "up-to-date"; checkedAt: number }
  | { state: "downloading"; version: string; percent: number }
  /** Downloaded: installs on restart (or when the app next quits). */
  | { state: "ready"; version: string }
  | { state: "error"; message: string; checkedAt: number };

export interface UpdateStatus {
  /** The running version. */
  current: string;
  channel: UpdateChannel;
  update: UpdateState;
}

/**
 * Events main sends to the UI, exposed by preload as `window.tesseraEvents`.
 * Each `on…` returns a function that stops listening.
 */
export interface TesseraEvents {
  onUpdateStatus(listener: (status: UpdateStatus) => void): () => void;
  /** "Check for Updates…" in the app menu: show the update status. */
  onShowUpdates(listener: () => void): () => void;
  /** A running `exports.start`, about four times a second. */
  onExportProgress(listener: (progress: ExportProgress) => void): () => void;
  /** A running `imports.start`, about four times a second. */
  onImportProgress(listener: (progress: ImportProgress) => void): () => void;
}

export interface AppInfo {
  name: string;
  version: string;
  platform: string;
  electron: string;
}

/**
 * A saved connection as the UI sees it. The password itself never leaves the
 * main process: the UI only learns whether one is saved.
 */
export type ConnectionSummary = Omit<ConnectionConfig, "secretRef" | "ssh"> & {
  hasPassword: boolean;
  ssh?: SshSettings;
  /** Whether the SSH password, or the private key's passphrase, is saved. */
  hasSshPassword: boolean;
};

/**
 * Connect through this SSH server. With `privateKeyPath` it logs in with
 * that key, and `sshPassword` (elsewhere) is the key's passphrase; without,
 * `sshPassword` is the password.
 */
export interface SshSettings {
  host: string;
  port: number;
  username: string;
  privateKeyPath?: string;
}

export interface ConnectionList {
  connections: ConnectionSummary[];
  /** False when the OS offers no secure storage; passwords then can't be saved. */
  canSavePasswords: boolean;
  /** A problem the user should know about, e.g. a damaged settings file that was set aside. */
  warning?: string;
}

export interface ConnectionInput {
  name: string;
  engine: EngineId;
  options: Record<string, string | number | boolean>;
  readOnly: boolean;
  color?: string;
  /** Stored in the OS keychain, never in the settings file. */
  password?: string;
  ssh?: SshSettings;
  /** The SSH password or key passphrase, stored in the OS keychain. */
  sshPassword?: string;
}

/**
 * Fields left out stay as they are. For `color`, `password`, `ssh` and
 * `sshPassword`, `null` clears the value (no `ssh` also clears `sshPassword`).
 */
export interface ConnectionPatch {
  name?: string;
  engine?: EngineId;
  options?: Record<string, string | number | boolean>;
  readOnly?: boolean;
  color?: string | null;
  password?: string | null;
  ssh?: SshSettings | null;
  sshPassword?: string | null;
}

export interface EngineInfo {
  engine: EngineId;
  displayName: string;
  capabilities: AdapterCapabilities;
  connectionFields: ConnectionField[];
  usesPassword: boolean;
  /** Whether connections can go through an SSH tunnel. */
  supportsSsh: boolean;
}

/**
 * Settings to test before (or without) saving. When editing a saved
 * connection, pass its `connectionId` and leave `password` (or
 * `sshPassword`) out to test with the stored one.
 */
export interface ConnectionTestInput {
  connectionId?: string;
  engine: EngineId;
  options: Record<string, string | number | boolean>;
  password?: string;
  ssh?: SshSettings;
  sshPassword?: string;
}

export interface ConnectionTestResult {
  durationMs: number;
}

export interface SessionInfo {
  connectionId: string;
  engine: EngineId;
  capabilities: AdapterCapabilities;
  readOnly: boolean;
}

export interface RunQueryOptions {
  /** The user confirmed the destructive statements listed by a `confirmation-required` error. */
  confirmed?: boolean;
}

export interface ChangeFailure {
  kind: "delete" | "update" | "insert";
  /** Position within its kind in the ChangeSet. */
  index: number;
  error: IpcError;
}

export interface ApplyChangesResult extends ChangeSetResult {
  /** True when the changes were applied as one transaction (so `failures` is empty). */
  transactional: boolean;
  failures: ChangeFailure[];
}

/** An error as it crosses IPC. */
export interface IpcError {
  code: ErrorCode;
  message: string;
  detail?: string;
  /** For `host-key-unknown` and `host-key-changed`: the key to show, and trust with `ssh.trustHostKey`. */
  hostKey?: HostKeyInfo;
}

export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: IpcError };

/** How CSV files are written. */
export interface CsvOptions {
  delimiter: "," | ";" | "	" | "|";
  /** A first line with the column names. */
  header: boolean;
  /** "utf8-bom" helps Excel recognise UTF-8; "latin1" writes characters it can't hold as "?". */
  encoding: "utf8" | "utf8-bom" | "utf16le" | "latin1";
  /** What NULL is written as. A value that reads the same is quoted, to tell the two apart. */
  nullText: string;
}

/** What to export. */
export type ExportSource =
  /** A table, view or collection, with the grid's filters and sort. */
  | { kind: "table"; connectionId: string; target: ObjectRef; filters?: Filter[]; sort?: { field: string; direction: "asc" | "desc" }[] }
  /**
   * Runs a query again and exports all its rows, beyond the query editor's
   * cap. Only for one statement that reads data, on engines whose
   * capabilities include `streaming`.
   */
  | { kind: "query"; connectionId: string; text: string }
  /** Rows the UI already has, such as a query result as shown. */
  | { kind: "rows"; connectionId: string; fields: FieldInfo[]; records: DataRecord[] };

/** Excel workbooks: one sheet, or more when there are more rows than a sheet holds. */
export interface XlsxOptions {
  /** A first row with the column names, in bold and frozen. */
  header: boolean;
}

/** JSON: one array of objects, or JSON Lines (an object per line, for tools that stream). */
export interface JsonOptions {
  style: "array" | "lines";
}

/** The SQL dialects INSERT statements can be written in. */
export type SqlDialect = "postgres" | "mysql" | "sqlserver" | "oracle" | "sqlite";

export interface SqlOptions {
  dialect: SqlDialect;
  /** The table the statements insert into; "schema.table" names a schema too. */
  table: string;
  /** Rows per INSERT statement (Oracle always takes one). */
  rowsPerStatement: number;
}

export type ExportFormat = "csv" | "xlsx" | "json" | "sql";

export type ExportOptions =
  | { format: "csv"; csv: CsvOptions }
  | { format: "xlsx"; xlsx: XlsxOptions }
  | { format: "json"; json: JsonOptions }
  | { format: "sql"; sql: SqlOptions };

export interface ExportRequest {
  /** A fresh UUID: it names the export in progress events and for `cancel`. */
  requestId: string;
  source: ExportSource;
  options: ExportOptions;
  /** Suggested in the save dialog, without an extension, e.g. "orders". */
  fileName: string;
}

export interface ExportResult {
  path: string;
  rows: number;
  /** The file's size. */
  bytes: number;
  durationMs: number;
  /**
   * Fields that first appeared after the header was written (documents
   * whose fields vary), so they aren't in the file.
   */
  skippedFields: string[];
}

export interface ExportProgress {
  requestId: string;
  rows: number;
  /** Bytes written so far; 0 for Excel, whose size is only known at the end. */
  bytes: number;
}

export type ImportFormat = "csv" | "xlsx" | "json";

/** How to read a file to import. */
export interface ImportFileOptions {
  /** CSV and Excel: the first row holds the column names. JSON files always name their fields. */
  header: boolean;
  /** CSV: the separator. Left out, it is guessed from the file's first lines. */
  delimiter?: string;
  /** Excel: the sheet to read. Left out, the first one. */
  sheet?: string;
}

/** The start of a file to import, and the columns Tessera found in it. */
export interface ImportPreview {
  fileId: string;
  /** The file's name, without its folder. */
  fileName: string;
  format: ImportFormat;
  /** In bytes. */
  size: number;
  /** The options it was read with, the guessed separator and the sheet read filled in. */
  options: ImportFileOptions;
  /** Excel: the workbook's sheets. */
  sheets?: string[];
  /** The columns, named from the header row (or column_1, column_2, …) or the JSON fields, with the kind of value each seems to hold. */
  columns: { name: string; kind: ColumnKind }[];
  /** The first rows, cell by cell as text; null for an empty cell. */
  rows: (string | null)[][];
  /** Rows read to guess each column's kind. */
  sampled: number;
  /** True when that was the whole file, so `sampled` is its number of rows. */
  complete: boolean;
}

/** Where an import goes: a table that exists, or a new one made for it. */
export type ImportDestination =
  | { kind: "existing"; target: ObjectRef }
  /** `parent` as for `DatabaseAdapter.createTable`. */
  | { kind: "new"; parent: ObjectRef; name: string };

/** One column of the file to import, and where it goes. Columns left out aren't imported. */
export interface ImportColumn {
  /** Its index in the preview's `columns`. */
  source: number;
  /** The table's column it goes into; for a new table, the name the column gets. */
  target: string;
  /** How its values are read: text, numbers, true/false, dates. */
  kind: ColumnKind;
  /** New tables: the column's type. Document stores need none. */
  type?: string;
}

export interface ImportRequest {
  /** A fresh UUID: it names the import in progress events and for `cancel`. */
  requestId: string;
  connectionId: string;
  fileId: string;
  /** As the preview returned them. */
  options: ImportFileOptions;
  destination: ImportDestination;
  columns: ImportColumn[];
}

export interface ImportResult {
  /** The table the rows went into. */
  target: ObjectRef;
  rows: number;
  /** True when the table was made for this import. */
  created: boolean;
  durationMs: number;
}

export interface ImportProgress {
  requestId: string;
  /** Rows imported so far. */
  rows: number;
  /**
   * How far through the file the import is: bytes read out of `totalBytes`.
   * For a workbook these count the compressed parts read, not the whole file.
   */
  bytes: number;
  totalBytes: number;
}

/** A schema on an open connection. */
export interface SchemaLocation {
  connectionId: string;
  schema: ObjectRef;
}

/** One table or view, as it compares (see `DiffStatus`: `added` means only in the source). */
export interface ComparedObject {
  kind: "table" | "view";
  name: string;
  status: DiffStatus;
  /** What differs, e.g. "1 column added, 1 index changed"; empty unless `changed`. */
  summary: string;
  /** The object's DDL on each side, absent where it doesn't exist. */
  sourceDdl?: string;
  targetDdl?: string;
}

export interface SchemaComparison {
  /** Tables, then views, by name. */
  objects: ComparedObject[];
  /** The migration script, with comments saying what it does; runnable as a whole. */
  script: string;
  /** Statements in it, not counting the transaction around them. 0 when there is nothing to do. */
  statements: number;
  warnings: string[];
}

export interface FilePickerOptions {
  title?: string;
  /** File types to offer, e.g. `{ name: "SQLite databases", extensions: ["db"] }`; `*` matches any. */
  filters?: { name: string; extensions: string[] }[];
  /** The file name suggested when creating one. */
  defaultName?: string;
}

export interface CreatedFile {
  path: string;
  existed: boolean;
}

type Bridged<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R>
    ? (...args: A) => Promise<IpcResult<R>>
    : Bridged<T[K]>;
};

/** What preload exposes as `window.tessera`: the API with every result wrapped in `IpcResult`. */
export type TesseraBridge = Bridged<TesseraApi>;

/** IPC channel names, kept in one place so main and preload can't drift apart. */
export const IpcChannel = {
  appGetInfo: "app:get-info",
  updatesStatus: "updates:status",
  updatesCheck: "updates:check",
  updatesSetChannel: "updates:set-channel",
  updatesInstall: "updates:install",
  licenceStatus: "licence:status",
  licenceInstall: "licence:install",
  licenceRemove: "licence:remove",
  licenceRequirePaid: "licence:require-paid",
  // Main → UI events.
  eventUpdateStatus: "event:update-status",
  eventShowUpdates: "event:show-updates",
  connectionsList: "connections:list",
  connectionsCreate: "connections:create",
  connectionsUpdate: "connections:update",
  connectionsDelete: "connections:delete",
  connectionsDuplicate: "connections:duplicate",
  filesChoose: "files:choose",
  filesCreate: "files:create",
  filesSaveImage: "files:save-image",
  dbEngines: "db:engines",
  dbTestConnection: "db:test-connection",
  dbOpen: "db:open",
  dbClose: "db:close",
  dbPing: "db:ping",
  dbListNamespaces: "db:list-namespaces",
  dbDescribe: "db:describe",
  dbRead: "db:read",
  dbInsert: "db:insert",
  dbUpdate: "db:update",
  dbDelete: "db:delete",
  dbRunQuery: "db:run-query",
  dbPreviewChanges: "db:preview-changes",
  dbApplyChanges: "db:apply-changes",
  dbGetDocument: "db:get-document",
  dbReplaceDocument: "db:replace-document",
  dbInsertDocument: "db:insert-document",
  dbGetKey: "db:get-key",
  dbPutKey: "db:put-key",
  dbCancel: "db:cancel",
  dbCompareSchemas: "db:compare-schemas",
  exportsStart: "exports:start",
  exportsCancel: "exports:cancel",
  exportsReveal: "exports:reveal",
  eventExportProgress: "event:export-progress",
  importsChoose: "imports:choose",
  importsPreview: "imports:preview",
  importsStart: "imports:start",
  importsCancel: "imports:cancel",
  eventImportProgress: "event:import-progress",
  sshTrustHostKey: "ssh:trust-host-key",
} as const;
