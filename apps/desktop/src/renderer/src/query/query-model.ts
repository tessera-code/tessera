import type { AdapterCapabilities, EngineId, ObjectRef, SqlDialect } from "@tessera/core";

/** Query editor helpers that don't need React or Monaco, so they can be tested. */

/** The Monaco language for an engine's query language. */
export function editorLanguage(engine: EngineId | undefined, capabilities?: AdapterCapabilities): string {
  if (engine === "postgres") return "pgsql";
  if (engine === "mysql") return "mysql";
  switch (capabilities?.queryLanguage) {
    case "mongo":
      return "javascript";
    case "redis":
      return "redis";
    default:
      return "sql";
  }
}

/** How to split an engine's SQL into statements (see `analyzeSql`). */
export function sqlDialect(engine: EngineId | undefined): SqlDialect {
  if (engine === "postgres") return { dollarQuotes: true };
  if (engine === "mysql") return { mysql: true, backticks: true };
  if (engine === "sqlite") return { sqlite: true };
  if (engine === "mssql") return { tsql: true };
  if (engine === "oracle") return { oracle: true };
  // CQL: $ quotes function bodies.
  if (engine === "cassandra") return { dollarQuotes: true };
  return {};
}

const SIMPLE_NAME = /^[a-z_][a-z0-9_]*$/;
/** Oracle folds unquoted names to upper case, so those are the ones that can go bare. */
const ORACLE_SIMPLE_NAME = /^[A-Z][A-Z0-9_$#]*$/;

/** A name as SQL needs it: bare when it's simple lower case, otherwise quoted. */
export function sqlName(name: string, engine?: EngineId): string {
  if (engine === "oracle") return ORACLE_SIMPLE_NAME.test(name) ? name : `"${name}"`;
  if (SIMPLE_NAME.test(name)) return name;
  if (engine === "mssql") return `[${name.replaceAll("]", "]]")}]`;
  return engine === "mysql" ? `\`${name.replaceAll("`", "``")}\`` : `"${name.replaceAll('"', '""')}"`;
}

/**
 * How a query refers to an object: without the database (queries run in the
 * connection's database), and without the default schema (`public`, or `dbo` on SQL Server).
 */
export function qualifiedName(ref: ObjectRef, engine?: EngineId, capabilities?: AdapterCapabilities): string {
  const parts = capabilities?.schemas ? ref.path.slice(1) : ref.path;
  const shown = parts.length === 2 && (parts[0] === "public" || (engine === "mssql" && parts[0] === "dbo")) ? parts.slice(1) : parts;
  return shown.map((p) => sqlName(p, engine)).join(".");
}

/** The starting query for "Open in query editor" (SQL, CQL or PartiQL, a Mongo shell find or a Redis SCAN), or "" for other engines. */
export function selectStatement(ref: ObjectRef, engine?: EngineId, capabilities?: AdapterCapabilities): string {
  if (capabilities?.queryLanguage === "mongo") {
    const [database = "", collection = ""] = ref.path;
    const target = /^[A-Za-z_]\w*$/.test(collection) && !collection.startsWith("get") ? `.${collection}` : `.getCollection(${JSON.stringify(collection)})`;
    return `db.getSiblingDB(${JSON.stringify(database)})${target}.find({}).limit(100)\n`;
  }
  if (capabilities?.queryLanguage === "redis") {
    // Key groups: the database, then a SCAN of the group's keys (its glob is the group's name).
    const [db = "db0", pattern = "*"] = ref.path;
    const glob = /^[\w:.\-*]+$/.test(pattern) ? pattern : JSON.stringify(pattern);
    return `SELECT ${db.replace(/^db/, "")}\nSCAN 0 MATCH ${glob} COUNT 1000\n`;
  }
  // PartiQL (DynamoDB) has no LIMIT; the adapter keeps at most 10,000 items of a result.
  if (capabilities?.queryLanguage === "partiql") return `SELECT *\nFROM "${ref.path.at(-1)!.replaceAll('"', '""')}";\n`;
  if (capabilities && capabilities.queryLanguage !== "sql" && capabilities.queryLanguage !== "cql") return "";
  // SQL Server: TOP instead of LIMIT, and the full name, since one connection reaches every database.
  if (engine === "mssql") return `SELECT TOP 100 *\nFROM ${ref.path.map((p) => sqlName(p, engine)).join(".")};\n`;
  if (engine === "oracle") return `SELECT *\nFROM ${qualifiedName(ref, engine, capabilities)}\nFETCH FIRST 100 ROWS ONLY;\n`;
  return `SELECT *\nFROM ${qualifiedName(ref, engine, capabilities)}\nLIMIT 100;\n`;
}

/**
 * Tables a statement mentions after FROM, JOIN, UPDATE or INTO, by the name
 * used for them in the query (the alias when there is one). Used to offer
 * their columns in autocomplete.
 */
export function referencedTables(sql: string): Map<string, string> {
  const out = new Map<string, string>();
  const pattern = /\b(?:from|join|update|into)\s+((?:"[^"]+"|[\w$]+)(?:\s*\.\s*(?:"[^"]+"|[\w$]+))*)(?:\s+(?:as\s+)?("?[\w$]+"?))?/gi;
  const reserved = /^(where|on|set|values|join|left|right|inner|outer|full|cross|group|order|limit|using|natural|select|returning|default)$/i;
  for (const match of sql.matchAll(pattern)) {
    const table = match[1]!.replace(/\s*\.\s*/g, ".").replaceAll('"', "");
    const alias = match[2]?.replaceAll('"', "");
    const last = table.split(".").pop()!;
    out.set(last, table);
    if (alias && !reserved.test(alias)) out.set(alias, table);
  }
  return out;
}

// --- history ---

export interface HistoryEntry {
  text: string;
  /** When it ran (ms since epoch). */
  at: number;
  ok: boolean;
  durationMs?: number;
  /** e.g. "120 rows", "3 rows affected", or the error message. */
  summary: string;
}

export const HISTORY_LIMIT = 200;

/** Adds a run to the history (newest first). Re-running the latest query replaces its entry. */
export function addToHistory(history: HistoryEntry[], entry: HistoryEntry): HistoryEntry[] {
  const rest = history[0]?.text === entry.text ? history.slice(1) : history;
  return [entry, ...rest].slice(0, HISTORY_LIMIT);
}

const historyKey = (connectionId: string) => `tessera.queryHistory.${connectionId}`;

/** History is kept per connection on this computer only (in the app's local storage). */
export function loadHistory(connectionId: string): HistoryEntry[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(historyKey(connectionId)) ?? "[]") as unknown;
    return Array.isArray(parsed) ? (parsed as HistoryEntry[]).filter((e) => typeof e?.text === "string") : [];
  } catch {
    return [];
  }
}

export function saveHistory(connectionId: string, history: HistoryEntry[]): void {
  try {
    if (history.length) localStorage.setItem(historyKey(connectionId), JSON.stringify(history));
    else localStorage.removeItem(historyKey(connectionId));
  } catch {
    // Storage full or unavailable: history is a convenience, so carry on.
  }
}
