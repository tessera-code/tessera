import { PAID_STATEMENTS, type StatementAnalysis } from "./adapter.js";

/**
 * Mongo shell (mongosh) commands such as `db.orders.find({ total: { $gt: 5 } }).sort({ _id: -1 })`,
 * parsed without running any JavaScript: values are read as literals, and
 * `ObjectId("…")`, `ISODate("…")` and the like become `ShellCall`s for the
 * adapter to turn into BSON. Kept free of the driver so the query editor can
 * split statements too.
 *
 * Statements: `show dbs`, `show collections`, `use <db>`, `db.<method>(…)`,
 * and `db.<collection>.<method>(…)` with cursor methods chained after it.
 * `db.getCollection("name")`, `db["name"]` and `db.getSiblingDB("db")` work
 * as in the shell. Statements end at `;` or at the end of a line.
 */

/** A constructor call in a value, e.g. ObjectId("…") or new Date("…"). */
export class ShellCall {
  constructor(
    readonly name: string,
    readonly args: ShellValue[],
  ) {}
}

/** A regular expression literal, e.g. /^ab/i. */
export class ShellRegex {
  constructor(
    readonly pattern: string,
    readonly flags: string,
  ) {}
}

export type ShellValue = null | boolean | number | string | ShellValue[] | ShellObject | ShellCall | ShellRegex;
export interface ShellObject {
  [key: string]: ShellValue;
}

export interface ShellStep {
  method: string;
  args: ShellValue[];
}

interface Located {
  text: string;
  start: number;
  end: number;
}

export type ShellStatementBody =
    | { kind: "show"; what: string }
    | { kind: "use"; database: string }
    /** `db.<method>(…)`; `database` is set by getSiblingDB. */
    | { kind: "db"; database?: string; method: string; args: ShellValue[] }
    /** `db.<collection>.<method>(…)` and the cursor methods chained after it. */
    | { kind: "collection"; database?: string; collection: string; method: string; args: ShellValue[]; chain: ShellStep[] };

export type ShellStatement = Located & ShellStatementBody;

export class ShellSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShellSyntaxError";
  }
}

// --- splitting ---

const CONTINUES = new Set([".", ",", "(", "[", "{", ":", "=", "+", "-", "*", "/", "&", "|", "?", "!"]);
const BEFORE_REGEX = new Set(["", "(", ",", ":", "[", "!", "&", "|", "?", "{", "}", ";", "="]);

/**
 * The statements in `text`, with their positions. A statement ends at `;` or
 * at a line break, unless the line plainly continues (an open bracket, a
 * trailing comma, or a next line starting with `.`). Never throws.
 */
export function splitMongoShell(text: string): Located[] {
  const out: Located[] = [];
  const n = text.length;
  let depth = 0;
  let start = -1;
  let lastSig = "";
  let lastEnd = 0;

  const finish = () => {
    if (start >= 0) out.push({ text: text.slice(start, lastEnd), start, end: lastEnd });
    start = -1;
    depth = 0;
    lastSig = "";
  };
  /** The next character that isn't whitespace or a comment, from `i`. */
  const nextSignificant = (i: number): string => {
    while (i < n) {
      const c = text[i]!;
      if (/\s/.test(c)) i++;
      else if (c === "/" && text[i + 1] === "/") while (i < n && text[i] !== "\n") i++;
      else if (c === "/" && text[i + 1] === "*") {
        const close = text.indexOf("*/", i + 2);
        i = close < 0 ? n : close + 2;
      } else return c;
    }
    return "";
  };

  let i = 0;
  while (i < n) {
    const c = text[i]!;
    if (c === "\n") {
      if (start >= 0 && depth === 0 && !CONTINUES.has(lastSig) && nextSignificant(i + 1) !== ".") finish();
      i++;
    } else if (/\s/.test(c)) {
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? n : close + 2;
    } else if (c === ";" && depth === 0) {
      finish();
      i++;
    } else {
      if (start < 0) start = i;
      let j = i + 1;
      if (c === '"' || c === "'" || c === "`") {
        while (j < n && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
        j = Math.min(n, j + 1);
      } else if (c === "/" && BEFORE_REGEX.has(lastSig)) {
        let inClass = false;
        while (j < n && text[j] !== "\n" && (inClass || text[j] !== "/")) {
          if (text[j] === "[") inClass = true;
          else if (text[j] === "]") inClass = false;
          j += text[j] === "\\" ? 2 : 1;
        }
        j = Math.min(n, j + 1);
        while (j < n && /[a-z]/i.test(text[j]!)) j++;
      } else if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) depth = Math.max(0, depth - 1);
      lastSig = /[\w$]/.test(c) || c === '"' || c === "'" || c === "`" ? "w" : c === "/" && j > i + 1 ? "w" : c;
      i = j;
      lastEnd = i;
    }
  }
  finish();
  return out;
}

/** The statement the cursor is in, as `statementAt` does for SQL. */
export function mongoStatementAt(text: string, offset: number): Located | undefined {
  const statements = splitMongoShell(text);
  const inside = statements.find((st) => offset >= st.start && offset <= st.end + 1);
  return inside ?? [...statements].reverse().find((st) => st.end <= offset) ?? statements[0];
}

// --- tokens ---

interface Token {
  type: "ident" | "number" | "string" | "regex" | "punct";
  value: string;
  /** For regexes: the flags. */
  flags?: string;
  pos: number;
}

function tokenize(text: string, base: number): Token[] {
  const tokens: Token[] = [];
  const n = text.length;
  let i = 0;
  const fail = (message: string, at: number): never => {
    throw new ShellSyntaxError(`${message} (at character ${base + at + 1})`);
  };
  while (i < n) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? n : close + 2;
    } else if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(text[j]!)) j++;
      tokens.push({ type: "ident", value: text.slice(i, j), pos: i });
      i = j;
    } else if (/\d/.test(c) || (c === "." && /\d/.test(text[i + 1] ?? ""))) {
      const m = /^(?:0[xX][\da-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(text.slice(i))!;
      tokens.push({ type: "number", value: m[0], pos: i });
      i += m[0].length;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let value = "";
      while (j < n && text[j] !== c) {
        if (text[j] === "\n") fail("A string isn't closed", i);
        if (text[j] === "\\") {
          const e = text[j + 1] ?? "";
          const simple: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };
          if (e in simple) {
            value += simple[e];
            j += 2;
          } else if (e === "x" && /^[\da-fA-F]{2}$/.test(text.slice(j + 2, j + 4))) {
            value += String.fromCharCode(parseInt(text.slice(j + 2, j + 4), 16));
            j += 4;
          } else if (e === "u" && text[j + 2] === "{") {
            const close = text.indexOf("}", j + 3);
            value += String.fromCodePoint(parseInt(text.slice(j + 3, close), 16));
            j = close + 1;
          } else if (e === "u" && /^[\da-fA-F]{4}$/.test(text.slice(j + 2, j + 6))) {
            value += String.fromCharCode(parseInt(text.slice(j + 2, j + 6), 16));
            j += 6;
          } else if (e === "\n") {
            j += 2;
          } else {
            value += e;
            j += 2;
          }
        } else {
          value += text[j];
          j++;
        }
      }
      if (j >= n) fail("A string isn't closed", i);
      tokens.push({ type: "string", value, pos: i });
      i = j + 1;
    } else if (c === "/") {
      const prev = tokens[tokens.length - 1];
      if (prev && (prev.type !== "punct" || ")]}".includes(prev.value))) fail("Arithmetic isn't supported", i);
      let j = i + 1;
      let inClass = false;
      while (j < n && (inClass || text[j] !== "/")) {
        if (text[j] === "\n") fail("A regular expression isn't closed", i);
        if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        j += text[j] === "\\" ? 2 : 1;
      }
      if (j >= n) fail("A regular expression isn't closed", i);
      const pattern = text.slice(i + 1, j);
      let k = j + 1;
      while (k < n && /[a-z]/i.test(text[k]!)) k++;
      tokens.push({ type: "regex", value: pattern, flags: text.slice(j + 1, k), pos: i });
      i = k;
    } else if ("{}[]():,.;-+".includes(c)) {
      tokens.push({ type: "punct", value: c, pos: i });
      i++;
    } else if (c === "`") {
      fail("Template strings aren't supported; use quotes", i);
    } else {
      fail(`Unexpected "${c}"`, i);
    }
  }
  return tokens;
}

// --- parsing ---

class Parser {
  private i = 0;
  constructor(
    private readonly tokens: Token[],
    private readonly base: number,
    private readonly length: number,
  ) {}

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.i + offset];
  }

  private fail(message: string, token = this.peek()): never {
    const at = this.base + (token ? token.pos : this.length);
    throw new ShellSyntaxError(`${message} (at character ${at + 1})`);
  }

  private isPunct(value: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t?.type === "punct" && t.value === value;
  }

  private expectPunct(value: string): void {
    if (!this.isPunct(value)) this.fail(`Expected "${value}"`);
    this.i++;
  }

  private ident(): string {
    const t = this.peek();
    if (t?.type !== "ident") this.fail("Expected a name");
    this.i++;
    return t.value;
  }

  atEnd(): boolean {
    return this.i >= this.tokens.length;
  }

  statement(): ShellStatementBody {
    const first = this.peek();
    if (first?.type !== "ident") this.fail("Expected db, show or use");
    if (first.value === "show") {
      this.i++;
      return { kind: "show", what: this.ident() };
    }
    if (first.value === "use") {
      this.i++;
      const t = this.peek();
      if (t?.type === "ident" || t?.type === "string") {
        this.i++;
        return { kind: "use", database: t.value };
      }
      this.fail("Expected a database name");
    }
    if (first.value !== "db") this.fail(`Unknown command "${first.value}". Start with db., show or use`, first);
    this.i++;
    return this.dbExpression();
  }

  private dbExpression(): ShellStatementBody {
    let database: string | undefined;
    let collection: string | undefined;
    const segments: string[] = [];
    for (;;) {
      if (this.isPunct("[")) {
        this.i++;
        const t = this.peek();
        if (t?.type !== "string") this.fail("Expected a collection name in quotes");
        this.i++;
        this.expectPunct("]");
        segments.push(t.value);
        continue;
      }
      this.expectPunct(".");
      const name = this.ident();
      if (!this.isPunct("(")) {
        segments.push(name);
        continue;
      }
      const args = this.args();
      const target = collection ?? (segments.length ? segments.join(".") : undefined);
      if (name === "getSiblingDB" && target === undefined) {
        database = this.stringArg(name, args);
        continue;
      }
      if (name === "getCollection" && target === undefined) {
        collection = this.stringArg(name, args);
        continue;
      }
      const base = database === undefined ? {} : { database };
      if (target === undefined) return { kind: "db", ...base, method: name, args };
      const chain: ShellStep[] = [];
      while (this.isPunct(".")) {
        this.i++;
        const method = this.ident();
        chain.push({ method, args: this.isPunct("(") ? this.args() : [] });
      }
      return { kind: "collection", ...base, collection: target, method: name, args, chain };
    }
  }

  private stringArg(method: string, args: ShellValue[]): string {
    const [arg] = args;
    if (typeof arg !== "string" || args.length !== 1) this.fail(`${method}() takes one name in quotes`);
    return arg;
  }

  private args(): ShellValue[] {
    this.expectPunct("(");
    const out: ShellValue[] = [];
    while (!this.isPunct(")")) {
      out.push(this.value());
      if (!this.isPunct(")")) this.expectPunct(",");
    }
    this.i++;
    return out;
  }

  value(): ShellValue {
    const t = this.peek();
    if (!t) this.fail("Expected a value");
    if (t.type === "string") {
      this.i++;
      return t.value;
    }
    if (t.type === "number") {
      this.i++;
      return Number(t.value);
    }
    if (t.type === "regex") {
      this.i++;
      return new ShellRegex(t.value, t.flags ?? "");
    }
    if (t.type === "punct") {
      if (t.value === "{") return this.object();
      if (t.value === "[") return this.array();
      if ((t.value === "-" || t.value === "+") && (this.peek(1)?.type === "number" || ["Infinity"].includes(this.peek(1)?.value ?? ""))) {
        this.i++;
        const v = this.value() as number;
        return t.value === "-" ? -v : v;
      }
      this.fail(`Unexpected "${t.value}"`);
    }
    // Names: literals, or constructor calls such as ObjectId("…") and new Date().
    this.i++;
    switch (t.value) {
      case "true":
        return true;
      case "false":
        return false;
      case "null":
      case "undefined":
        return null;
      case "NaN":
        return NaN;
      case "Infinity":
        return Infinity;
    }
    let name = t.value;
    if (name === "new") name = this.ident();
    if (name === "function") this.fail(`"function" isn't a value. Variables and functions aren't supported here`, t);
    if (!this.isPunct("(")) this.fail(`"${name}" isn't a value. Variables and functions aren't supported here`, t);
    return new ShellCall(name, this.args());
  }

  private object(): ShellObject {
    this.expectPunct("{");
    const out: ShellObject = {};
    while (!this.isPunct("}")) {
      const k = this.peek();
      if (!k || (k.type !== "ident" && k.type !== "string" && k.type !== "number")) this.fail("Expected a field name");
      this.i++;
      this.expectPunct(":");
      Object.defineProperty(out, k.value, { value: this.value(), enumerable: true, writable: true, configurable: true });
      if (!this.isPunct("}")) this.expectPunct(",");
    }
    this.i++;
    return out;
  }

  private array(): ShellValue[] {
    this.expectPunct("[");
    const out: ShellValue[] = [];
    while (!this.isPunct("]")) {
      out.push(this.value());
      if (!this.isPunct("]")) this.expectPunct(",");
    }
    this.i++;
    return out;
  }

  rest(): void {
    if (!this.atEnd()) this.fail("Unexpected text after the command");
  }
}

/** Parses every statement. Throws `ShellSyntaxError`, naming the position, for anything it can't read. */
export function parseMongoShell(text: string): ShellStatement[] {
  return splitMongoShell(text).map((located) => {
    const parser = new Parser(tokenize(located.text, located.start), located.start, located.text.length);
    const statement = parser.statement();
    parser.rest();
    return { ...statement, ...located } as ShellStatement;
  });
}

/** Reads one shell value, e.g. a filter typed into the grid: `{ total: { $gt: 5 } }`. */
export function parseMongoValue(text: string): ShellValue {
  const parser = new Parser(tokenize(text, 0), 0, text.length);
  const value = parser.value();
  parser.rest();
  return value;
}

// --- analysis ---

const READ_COLLECTION_METHODS = new Set([
  "find",
  "findOne",
  "aggregate",
  "countDocuments",
  "count",
  "estimatedDocumentCount",
  "distinct",
  "getIndexes",
  "listIndexes",
  "stats",
  "watch",
]);
const READ_DB_METHODS = new Set(["getCollectionNames", "getCollectionInfos", "listCollections", "stats", "getName", "version", "aggregate"]);
const READ_COMMANDS = new Set(
  [
    "ping",
    "hello",
    "isMaster",
    "buildInfo",
    "serverStatus",
    "dbStats",
    "collStats",
    "listCollections",
    "listDatabases",
    "listIndexes",
    "count",
    "distinct",
    "find",
    "aggregate",
    "connectionStatus",
    "hostInfo",
    "getParameter",
    "getCmdLineOpts",
    "currentOp",
    "explain",
    "validate",
    "dataSize",
    "getLog",
  ].map((c) => c.toLowerCase()),
);

function isPlainObject(value: ShellValue | undefined): value is ShellObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof ShellCall) && !(value instanceof ShellRegex);
}

/** Whether an aggregation pipeline writes ($out or $merge). */
function pipelineWrites(pipeline: ShellValue | undefined): boolean {
  return Array.isArray(pipeline) && pipeline.some((stage) => isPlainObject(stage) && ("$out" in stage || "$merge" in stage));
}

const emptyFilter = (filter: ShellValue | undefined) => filter === undefined || (isPlainObject(filter) && Object.keys(filter).length === 0);

function classify(st: ShellStatement): Omit<StatementAnalysis, "text"> {
  switch (st.kind) {
    case "show":
      return { command: "show", kind: "read" };
    case "use":
      return { command: "use", kind: "control" };
    case "db": {
      if (st.method === "runCommand" || st.method === "adminCommand") {
        const [cmd] = st.args;
        const name = isPlainObject(cmd) ? (Object.keys(cmd)[0] ?? "") : "";
        const reads = READ_COMMANDS.has(name.toLowerCase()) && !(isPlainObject(cmd) && pipelineWrites(cmd["pipeline"]));
        const command = name || st.method;
        if (name === "dropDatabase") return { command, kind: "write", destructive: "dropDatabase deletes the database and every collection in it." };
        if (name === "drop") return { command, kind: "write", destructive: `drop deletes the collection ${String(isPlainObject(cmd) ? cmd["drop"] : "")} and all its documents.` };
        return { command, kind: reads ? "read" : "write" };
      }
      if (st.method === "dropDatabase") return { command: st.method, kind: "write", destructive: "dropDatabase() deletes the database and every collection in it." };
      const reads = READ_DB_METHODS.has(st.method) && !(st.method === "aggregate" && pipelineWrites(st.args[0]));
      return { command: st.method, kind: reads ? "read" : "write" };
    }
    case "collection": {
      const name = st.collection;
      if (st.method === "drop") return { command: "drop", kind: "write", destructive: `drop() deletes the collection ${name} and all its documents.` };
      if ((st.method === "deleteMany" || st.method === "remove") && emptyFilter(st.args[0])) {
        return { command: st.method, kind: "write", destructive: `${st.method} with an empty filter removes every document of ${name}.` };
      }
      if (st.method === "updateMany" && emptyFilter(st.args[0])) {
        return { command: st.method, kind: "write", destructive: `updateMany with an empty filter changes every document of ${name}.` };
      }
      const reads = READ_COLLECTION_METHODS.has(st.method) && !(st.method === "aggregate" && pipelineWrites(st.args[0]));
      return { command: st.method, kind: reads ? "read" : "write" };
    }
  }
}

/**
 * Methods and commands (`db.runCommand({ name: … })`) that use paid functionality on remote
 * databases (ADR 0002). Inserting into a collection that doesn't exist also creates it, but
 * that's adding data, which is free.
 */
const MONGO_PAID: Record<string, string> = {
  ...Object.fromEntries(
    ["createCollection", "createView", "create", "createIndex", "createIndexes", "ensureIndex", "createSearchIndex", "createSearchIndexes"].map((m) => [m, PAID_STATEMENTS.objects]),
  ),
  ...Object.fromEntries(
    [
      "createUser",
      "updateUser",
      "dropUser",
      "dropAllUsers",
      "dropAllUsersFromDatabase",
      "changeUserPassword",
      "grantRolesToUser",
      "revokeRolesFromUser",
      "createRole",
      "updateRole",
      "dropRole",
      "dropAllRoles",
      "dropAllRolesFromDatabase",
      "grantPrivilegesToRole",
      "revokePrivilegesFromRole",
      "grantRolesToRole",
      "revokeRolesFromRole",
    ].map((m) => [m, PAID_STATEMENTS.users]),
  ),
  ...Object.fromEntries(["replSetInitiate", "replSetReconfig", "replSetStepDown", "replSetFreeze", "replSetSyncFrom"].map((m) => [m, PAID_STATEMENTS.replication])),
};

/**
 * Every statement, classified like `analyzeSql` does for SQL. A statement
 * that can't be parsed counts as a write, so read-only connections refuse it.
 */
export function analyzeMongoShell(text: string): StatementAnalysis[] {
  return splitMongoShell(text).map((located) => {
    try {
      const [statement] = parseMongoShell(located.text);
      if (!statement) return { text: located.text, command: "?", kind: "write" as const };
      const analysis: StatementAnalysis = { text: located.text, ...classify(statement) };
      const paid = MONGO_PAID[analysis.command];
      return paid ? { ...analysis, paid } : analysis;
    } catch {
      return { text: located.text, command: "?", kind: "write" as const };
    }
  });
}
