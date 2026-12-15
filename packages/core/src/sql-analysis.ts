import { PAID_STATEMENTS, type StatementAnalysis } from "./adapter.js";

/**
 * Splits SQL into statements and classifies them, without a full parser:
 * enough to keep read-only connections read-only and to ask before
 * statements that can wipe data. When unsure it errs on the safe side
 * (treats a statement as a write, or as destructive).
 *
 * Strings, quoted names, comments and (for Postgres) $$-quoted bodies are
 * skipped, so `SELECT 'DROP TABLE x'` is a read.
 */

export interface SqlDialect {
  /** Postgres `$tag$ … $tag$` strings. */
  dollarQuotes?: boolean;
  /** MySQL `` `name` `` identifiers. */
  backticks?: boolean;
  /** MySQL: backslash escapes in every string, and `#` comments. */
  mysql?: boolean;
  /** SQLite: `[name]` and ``` `name` ``` identifiers, and `;` inside CREATE TRIGGER … BEGIN … END bodies. */
  sqlite?: boolean;
  /**
   * SQL Server (T-SQL): `[name]` identifiers, and `GO` lines between batches.
   * Semicolons are optional in T-SQL, so a "statement" here can hold several:
   * every write and destructive keyword in it counts, not only the first.
   */
  tsql?: boolean;
  /**
   * Oracle: `q'[…]'` strings, `$` and `#` in names, a `/` line ending a
   * statement (as in SQL*Plus and SQL Developer), and PL/SQL, whose `;`
   * don't end the statement: an anonymous block (BEGIN or DECLARE) runs to
   * its last END, and CREATE PROCEDURE, FUNCTION, PACKAGE, TRIGGER or TYPE
   * to a `/` line or the end of the text.
   */
  oracle?: boolean;
}

/** Oracle's alternative quoting: q'[…]', Q'{…}', nq'<…>', q'!…!'. */
const Q_QUOTE = /^[nN]?[qQ]'(.)/s;
const Q_CLOSERS: Record<string, string> = { "[": "]", "{": "}", "(": ")", "<": ">" };

/** Whether `i` is the start of a line holding only `/` (SQL*Plus's "run this"). */
function isSlashLine(sql: string, i: number): boolean {
  const lineStart = sql.lastIndexOf("\n", i - 1) + 1;
  const lineEnd = sql.indexOf("\n", i);
  return sql.slice(lineStart, lineEnd < 0 ? sql.length : lineEnd).trim() === "/";
}

/**
 * Whether an Oracle statement so far is PL/SQL whose `;` don't end it.
 * Anonymous blocks end once their BEGIN … END pairs (counting CASE … END,
 * not END IF or END LOOP) balance out; program units only at a `/` line.
 */
function inPlsql(tokens: Token[]): boolean {
  const words = tokens.filter((t) => t.type === "word").map((t) => t.value);
  if (words[0] === "CREATE") {
    let at = 1;
    if (words[at] === "OR" && words[at + 1] === "REPLACE") at += 2;
    if (words[at] === "EDITIONABLE" || words[at] === "NONEDITIONABLE" || words[at] === "EDITIONING") at++;
    return ["PROCEDURE", "FUNCTION", "PACKAGE", "TRIGGER", "TYPE", "LIBRARY"].includes(words[at] ?? "");
  }
  if (words[0] !== "BEGIN" && words[0] !== "DECLARE") return false;
  let open = 0;
  let begun = false;
  for (const [i, word] of words.entries()) {
    if (word === "BEGIN" || (word === "CASE" && words[i - 1] !== "END")) {
      open++;
      if (word === "BEGIN") begun = true;
    } else if (word === "END" && !["IF", "LOOP"].includes(words[i + 1] ?? "")) open--;
  }
  return !begun || open > 0;
}

/** Whether an Oracle statement is PL/SQL (an anonymous block or a program unit), which keeps its final `;`. */
function isPlsql(tokens: Token[]): boolean {
  const first = tokens.find((t) => t.type === "word")?.value;
  return first === "BEGIN" || first === "DECLARE" || (first === "CREATE" && inPlsql(tokens));
}

/** A `GO` line: sqlcmd's and SSMS's batch separator (optionally with a repeat count). */
const GO_LINE = /^[ \t]*GO(?:[ \t]+\d+)?[ \t]*(?:--[^\n]*)?$/i;

/**
 * T-SQL text as the batches sent to the server one at a time: split at `GO`
 * lines, as sqlcmd and SSMS do (a line holding only GO, even inside a
 * comment). Empty batches are dropped.
 */
export function splitTsqlBatches(sql: string): string[] {
  const batches: string[] = [];
  let current: string[] = [];
  for (const line of sql.split(/\r?\n/)) {
    if (GO_LINE.test(line)) {
      batches.push(current.join("\n"));
      current = [];
    } else current.push(line);
  }
  batches.push(current.join("\n"));
  return batches.filter((b) => b.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").trim() !== "");
}

interface Token {
  type: "word" | "ident" | "string" | "punct";
  /** Words are upper-cased; other tokens keep their text. */
  value: string;
  /** Parenthesis depth the token sits at. */
  depth: number;
}

interface RawStatement {
  text: string;
  /** Where `text` starts and ends in the input. */
  start: number;
  end: number;
  tokens: Token[];
}

export function splitSql(sql: string, dialect: SqlDialect = {}): RawStatement[] {
  const statements: RawStatement[] = [];
  let tokens: Token[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  const n = sql.length;

  const finish = (end: number) => {
    const raw = sql.slice(start, end);
    const from = start + (raw.length - raw.trimStart().length);
    const to = end - (raw.length - raw.trimEnd().length);
    if (tokens.length > 0) statements.push({ text: sql.slice(from, to), start: from, end: to, tokens });
    tokens = [];
    depth = 0;
  };

  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (/\s/.test(c)) {
      i++;
    } else if ((c === "-" && next === "-") || (dialect.mysql && c === "#")) {
      while (i < n && sql[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      let nest = 1;
      i += 2;
      while (i < n && nest > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          nest++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          nest--;
          i += 2;
        } else i++;
      }
    } else if (dialect.oracle && c === "/" && isSlashLine(sql, i)) {
      finish(i);
      start = i + 1;
      i++;
    } else if (dialect.oracle && /[nNqQ]/.test(c) && !/[\w$#]/.test(sql[i - 1] ?? "") && Q_QUOTE.test(sql.slice(i, i + 4))) {
      const quote = sql.indexOf("'", i);
      const open = sql[quote + 1]!;
      const closing = `${Q_CLOSERS[open] ?? open}'`;
      const end = sql.indexOf(closing, quote + 2);
      const close = end < 0 ? n : end;
      tokens.push({ type: "string", value: sql.slice(quote + 2, close), depth });
      i = end < 0 ? n : end + 2;
    } else if (c === "'") {
      const prev = sql[i - 1];
      const backslashes = dialect.mysql || prev === "E" || prev === "e";
      let j = i + 1;
      while (j < n) {
        if (backslashes && sql[j] === "\\") j += 2;
        else if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j++;
      }
      tokens.push({ type: "string", value: sql.slice(i + 1, j), depth });
      i = j + 1;
    } else if ((dialect.sqlite || dialect.tsql) && c === "[") {
      const end = sql.indexOf("]", i + 1);
      const close = end < 0 ? n : end;
      tokens.push({ type: "ident", value: sql.slice(i + 1, close), depth });
      i = close + 1;
    } else if (c === '"' || ((dialect.backticks || dialect.sqlite) && c === "`")) {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === c && sql[j + 1] === c) j += 2;
        else if (sql[j] === c) break;
        else j++;
      }
      tokens.push({ type: "ident", value: sql.slice(i + 1, j).replaceAll(c + c, c), depth });
      i = j + 1;
    } else if (dialect.dollarQuotes && c === "$" && !/[\w$]/.test(sql[i - 1] ?? "") && /^\$(?:[A-Za-z_]\w*)?\$/.test(sql.slice(i, i + 64))) {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 64))![0];
      const end = sql.indexOf(tag, i + tag.length);
      const close = end < 0 ? n : end;
      tokens.push({ type: "string", value: sql.slice(i + tag.length, close), depth });
      i = end < 0 ? n : end + tag.length;
    } else if (/[A-Za-z_]/.test(c) || (dialect.tsql && (c === "@" || c === "#"))) {
      // T-SQL names can start with @ (variables) or # (temporary tables).
      let j = i + 1;
      while (j < n && (dialect.tsql ? /[\w$@#]/ : dialect.oracle ? /[\w$#]/ : /[\w$]/).test(sql[j]!)) j++;
      const word = sql.slice(i, j).toUpperCase();
      // T-SQL: a GO line ends the batch, like a semicolon.
      if (dialect.tsql && word === "GO") {
        const lineStart = sql.lastIndexOf("\n", i - 1) + 1;
        const lineEnd = sql.indexOf("\n", i) < 0 ? n : sql.indexOf("\n", i);
        if (GO_LINE.test(sql.slice(lineStart, lineEnd).replace(/\r$/, ""))) {
          finish(lineStart);
          start = lineEnd;
          i = lineEnd;
          continue;
        }
      }
      tokens.push({ type: "word", value: word, depth });
      i = j;
    } else if (c === ";" && ((dialect.sqlite && inTriggerBody(tokens)) || (dialect.oracle && inPlsql(tokens)))) {
      tokens.push({ type: "punct", value: c, depth });
      i++;
    } else if (c === ";" && dialect.oracle && isPlsql(tokens)) {
      // The END; that closes an anonymous block: PL/SQL needs its semicolon.
      tokens.push({ type: "punct", value: c, depth });
      finish(i + 1);
      start = i + 1;
      i++;
    } else if (c === ";") {
      finish(i);
      start = i + 1;
      i++;
    } else {
      if (c === "(") tokens.push({ type: "punct", value: c, depth: depth++ });
      else if (c === ")") tokens.push({ type: "punct", value: c, depth: (depth = Math.max(0, depth - 1)) });
      else tokens.push({ type: "punct", value: c, depth });
      i++;
    }
  }
  finish(n);
  return statements;
}

/**
 * Whether a SQLite statement so far is inside a trigger body, where `;` ends
 * the trigger's inner statements rather than the CREATE TRIGGER. CASE … END
 * pairs inside the body balance out.
 */
function inTriggerBody(tokens: Token[]): boolean {
  const words = tokens.filter((t) => t.type === "word").map((t) => t.value);
  const at = words[1] === "TEMP" || words[1] === "TEMPORARY" ? 2 : 1;
  if (words[0] !== "CREATE" || words[at] !== "TRIGGER") return false;
  let open = 0;
  for (const word of words) {
    if (word === "BEGIN" || word === "CASE") open++;
    else if (word === "END") open--;
  }
  return open > 0;
}

/** SQLite pragmas that change the file even without `= value`. */
const WRITING_PRAGMAS = new Set(["OPTIMIZE", "INCREMENTAL_VACUUM", "WAL_CHECKPOINT", "SHRINK_MEMORY"]);

const READ_COMMANDS = new Set(["SELECT", "WITH", "VALUES", "TABLE", "SHOW", "EXPLAIN", "DESCRIBE", "DESC", "FETCH", "MOVE", "CLOSE", "DECLARE"]);
const CONTROL_COMMANDS = new Set(["BEGIN", "START", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE", "SET", "RESET"]);
/** Words that make a statement that starts like a read change data (data-modifying CTEs, EXPLAIN ANALYZE DELETE …). */
const WRITE_WORDS = new Set(["INSERT", "UPDATE", "DELETE", "MERGE"]);
/** Settings that would turn read-only mode off again. */
const READ_ONLY_ESCAPES = /\b(?:default_)?transaction_read_only\b|\btx_read_only\b|\btransaction_read_only\b/i;

/** UPDATE / DELETE used as a clause rather than a statement: FOR UPDATE, ON DELETE CASCADE, DO UPDATE … */
function isClause(tokens: Token[], at: number): boolean {
  const prev = tokens[at - 1];
  return prev?.type === "word" && ["FOR", "KEY", "ON", "DO"].includes(prev.value);
}

/** The table name after `at`, e.g. `"shop"."orders"` → shop.orders. */
function nameAfter(tokens: Token[], at: number): string {
  const parts: string[] = [];
  for (let i = at; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === "ident" || (t.type === "word" && !["ONLY", "FROM", "TABLE", "SET", "WHERE", "USING", "AS"].includes(t.value))) {
      parts.push(t.type === "word" ? t.value.toLowerCase() : t.value);
      if (tokens[i + 1]?.value !== ".") break;
      i++;
    } else if (parts.length) break;
    else if (t.type === "word" && (t.value === "ONLY" || t.value === "FROM" || t.value === "TABLE")) continue;
    else break;
  }
  return parts.join(".") || "the table";
}

/** True when a WHERE appears at `depth` after `from`, before the group at that depth closes. */
function hasWhere(tokens: Token[], from: number, depth: number): boolean {
  for (let i = from + 1; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === "punct" && t.value === ")" && t.depth < depth) return false;
    if (t.type === "word" && t.value === "WHERE" && t.depth === depth) return true;
  }
  return false;
}

function destructiveReason(tokens: Token[], command: string): string | undefined {
  if (command === "DROP") {
    const what = tokens[1]?.type === "word" ? tokens[1].value.toLowerCase() : "object";
    return `DROP ${what.toUpperCase()} permanently removes the ${what} and everything in it.`;
  }
  if (command === "TRUNCATE") return `TRUNCATE removes every row of ${nameAfter(tokens, 1)}.`;
  if (command === "ALTER" && tokens.some((t) => t.type === "word" && t.value === "DROP" && t.depth === 0)) {
    return "ALTER … DROP permanently removes a column, constraint or other part of the object.";
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type !== "word" || (t.value !== "DELETE" && t.value !== "UPDATE") || isClause(tokens, i)) continue;
    if (!hasWhere(tokens, i, t.depth)) {
      return t.value === "DELETE"
        ? `DELETE without WHERE removes every row of ${nameAfter(tokens, i + 1)}.`
        : `UPDATE without WHERE changes every row of ${nameAfter(tokens, i + 1)}.`;
    }
  }
  return undefined;
}

function classify(tokens: Token[]): Pick<StatementAnalysis, "command" | "kind"> {
  const first = tokens.find((t) => !(t.type === "punct" && t.value === "("));
  const command = first?.type === "word" ? first.value : "?";
  const text = tokens.map((t) => t.value).join(" ");
  const words = tokens.filter((t) => t.type === "word").map((t) => t.value);
  // Turning read-only mode off is a write, however it's phrased (SET, set_config(), BEGIN READ WRITE …).
  if (READ_ONLY_ESCAPES.test(text) || /\bREAD WRITE\b/.test(words.join(" ")) || /\bSESSION (?:CHARACTERISTICS|AUTHORIZATION)\b/.test(words.join(" "))) {
    return { command, kind: "write" };
  }
  // SQLite: PRAGMA name reads a setting, PRAGMA name = value changes it.
  if (command === "PRAGMA") {
    const name = (tokens[2]?.value === "." ? words[2] : words[1]) ?? ""; // PRAGMA [schema.]name
    const writes = tokens.some((t) => t.type === "punct" && t.value === "=") || WRITING_PRAGMAS.has(name);
    return { command, kind: writes ? "write" : "read" };
  }
  if (CONTROL_COMMANDS.has(command)) return { command, kind: command === "SET" && words[1] === "ROLE" ? "write" : "control" };
  if (READ_COMMANDS.has(command)) {
    const writes = tokens.some((t, i) => t.type === "word" && WRITE_WORDS.has(t.value) && !isClause(tokens, i));
    const selectInto = command === "SELECT" && tokens.some((t) => t.type === "word" && t.value === "INTO" && t.depth === 0);
    return { command, kind: writes || selectInto ? "write" : "read" };
  }
  return { command, kind: "write" };
}

/** Every statement in `sql`, classified. Comment-only input gives an empty list. */
export function analyzeSql(sql: string, dialect: SqlDialect = {}): StatementAnalysis[] {
  return splitSql(sql, dialect).map(({ text, tokens }) => {
    const analysis = analyzeOne(text, tokens, dialect);
    const paid = paidReason(tokens, dialect.tsql === true);
    return paid ? { ...analysis, paid } : analysis;
  });
}

function analyzeOne(text: string, tokens: Token[], dialect: SqlDialect): StatementAnalysis {
  if (dialect.oracle) return analyzeOracle(text, tokens);
  const { command, kind } = dialect.tsql ? classifyTsql(tokens) : classify(tokens);
  const destructive = dialect.tsql ? tsqlDestructiveReason(tokens) : destructiveReason(tokens, command);
  return destructive ? { text, command, kind, destructive } : { text, command, kind };
}

// --- Paid statements (ADR 0002) ---

const USER_OBJECTS = new Set(["USER", "ROLE", "LOGIN", "GROUP"]);
const REPLICAS = new Set(["SLAVE", "REPLICA", "GROUP_REPLICATION"]);

/**
 * The paid functionality a statement uses (see `StatementAnalysis.paid`): CREATE (users
 * and roles count as user management), GRANT, REVOKE and other user and role changes,
 * BACKUP and RESTORE, and replication commands. Changing or dropping other objects is free.
 * Only the statement's first word counts, except in T-SQL, where a statement can hold
 * several: there every word that starts one does. Dynamic SQL inside strings isn't seen.
 */
function paidReason(tokens: Token[], tsql: boolean): string | undefined {
  const firstWord = tokens.findIndex((t) => t.type === "word");
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type !== "word" || isClause(tokens, i)) continue;
    if (tsql ? i !== firstWord && !startsTsqlStatement(tokens, i, t.depth) && !["REVOKE", "DENY", "BACKUP", "RESTORE"].includes(t.value) : i !== firstWord) continue;
    const next = tokens.slice(i + 1).find((x) => x.type === "word")?.value ?? "";
    switch (t.value) {
      case "CREATE":
        return USER_OBJECTS.has(next) ? PAID_STATEMENTS.users : PAID_STATEMENTS.objects;
      case "GRANT":
      case "REVOKE":
      case "DENY":
      case "REASSIGN":
        return PAID_STATEMENTS.users;
      case "ALTER":
        if (USER_OBJECTS.has(next) || next === "DEFAULT") return PAID_STATEMENTS.users;
        break;
      case "DROP":
      case "RENAME":
        if (USER_OBJECTS.has(next)) return PAID_STATEMENTS.users;
        break;
      case "SET":
        if (next === "PASSWORD") return PAID_STATEMENTS.users;
        break;
      case "BACKUP":
      case "RESTORE":
        return PAID_STATEMENTS.backup;
      case "CHANGE":
        if (next === "MASTER" || next === "REPLICATION") return PAID_STATEMENTS.replication;
        break;
      case "START":
      case "STOP":
      case "RESET":
        if (REPLICAS.has(next)) return PAID_STATEMENTS.replication;
        break;
    }
  }
  return undefined;
}

// --- Oracle ---

/**
 * PL/SQL can do anything, so it's a write. An anonymous block runs at once,
 * so each statement in it is checked for DELETE or UPDATE without WHERE
 * (DDL inside EXECUTE IMMEDIATE is a string, so it isn't seen); creating a
 * procedure or trigger runs nothing. ALTER SESSION only changes settings.
 */
function analyzeOracle(text: string, tokens: Token[]): StatementAnalysis {
  const words = tokens.filter((t) => t.type === "word").map((t) => t.value);
  const command = words[0] ?? "?";
  let kind: StatementAnalysis["kind"];
  let destructive: string | undefined;
  if (isPlsql(tokens)) {
    kind = "write";
    if (command !== "CREATE") {
      let from = 0;
      for (let i = 0; i <= tokens.length && !destructive; i++) {
        if (i < tokens.length && !(tokens[i]!.type === "punct" && tokens[i]!.value === ";")) continue;
        const part = tokens.slice(from, i);
        from = i + 1;
        if (part.length) destructive = destructiveReason(part, "");
      }
    }
  } else if (command === "ALTER" && words[1] === "SESSION") {
    kind = "control";
  } else {
    kind = classify(tokens).kind;
    destructive = destructiveReason(tokens, command);
  }
  return destructive ? { text, command, kind, destructive } : { text, command, kind };
}

// --- T-SQL: statements without semicolons ---

/** Words that change data or the database wherever they appear in a T-SQL batch. */
const TSQL_WRITE_WORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "EXEC",
  "EXECUTE",
  "GRANT",
  "REVOKE",
  "DENY",
  "BACKUP",
  "RESTORE",
  "DBCC",
  "BULK",
  "KILL",
  "SHUTDOWN",
  "RECONFIGURE",
  "INTO",
]);
const TSQL_CONTROL = new Set(["BEGIN", "COMMIT", "ROLLBACK", "SAVE", "SET", "USE", "DECLARE", "PRINT", "IF", "WHILE", "WAITFOR", "END"]);
/** Words that start a new T-SQL statement, so a DELETE's WHERE must come before them. SET is left out: UPDATE … SET. */
const TSQL_STATEMENT_START = new Set([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "EXEC",
  "EXECUTE",
  "DECLARE",
  "IF",
  "WHILE",
  "BEGIN",
  "PRINT",
  "USE",
  "RETURN",
  "GRANT",
  "WITH",
]);
const SET_OPERATORS = new Set(["UNION", "ALL", "EXCEPT", "INTERSECT"]);

/** Whether the word at `i` starts a new statement (not e.g. the SELECT of INSERT … SELECT or UNION SELECT). */
function startsTsqlStatement(tokens: Token[], i: number, depth: number): boolean {
  const t = tokens[i]!;
  if (t.type !== "word" || t.depth !== depth || !TSQL_STATEMENT_START.has(t.value) || isClause(tokens, i)) return false;
  const prev = tokens[i - 1];
  if (t.value === "SELECT" && prev?.type === "word" && (SET_OPERATORS.has(prev.value) || prev.value === "AS")) return false;
  if (t.value === "SELECT" && prev?.type === "punct" && prev.value === ")") return false; // INSERT INTO t (a, b) SELECT …
  return true;
}

function classifyTsql(tokens: Token[]): Pick<StatementAnalysis, "command" | "kind"> {
  const first = tokens.find((t) => !(t.type === "punct" && t.value === "("));
  const command = first?.type === "word" ? first.value : "?";
  const writes = tokens.some((t, i) => t.type === "word" && TSQL_WRITE_WORDS.has(t.value) && !isClause(tokens, i));
  // A procedure called by name alone (sp_who, xp_cmdshell …) may change anything.
  if (writes || /^(SP|XP)_/.test(command)) return { command, kind: "write" };
  if (TSQL_CONTROL.has(command)) return { command, kind: "control" };
  if (READ_COMMANDS.has(command)) return { command, kind: "read" };
  return { command, kind: "write" };
}

/** The first destructive statement anywhere in a T-SQL batch, with why. */
function tsqlDestructiveReason(tokens: Token[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type !== "word" || isClause(tokens, i)) continue;
    // Where this statement ends: the next word that starts another, at the same depth.
    let end = i + 1;
    while (end < tokens.length && !startsTsqlStatement(tokens, end, t.depth)) end++;
    const statement = tokens.slice(i, end);
    if (t.value === "DROP" && startsTsqlStatement(tokens, i, t.depth)) return destructiveReason(statement, "DROP");
    if (t.value === "TRUNCATE") return destructiveReason(statement, "TRUNCATE");
    if (t.value === "ALTER") {
      const reason = destructiveReason(statement.map((x) => ({ ...x, depth: x.depth - t.depth })), "ALTER");
      if (reason) return reason;
    }
    if ((t.value === "DELETE" || t.value === "UPDATE") && !hasWhere(statement, 0, t.depth)) {
      return t.value === "DELETE"
        ? `DELETE without WHERE removes every row of ${nameAfter(statement, 1)}.`
        : `UPDATE without WHERE changes every row of ${nameAfter(statement, 1)}.`;
    }
  }
  return undefined;
}

/**
 * The statement the cursor is in, for "run statement at cursor". A cursor
 * between statements (e.g. just after a `;`) picks the one before it, else
 * the next one.
 */
export function statementAt(sql: string, offset: number, dialect: SqlDialect = {}): { text: string; start: number; end: number } | undefined {
  const statements = splitSql(sql, dialect);
  const inside = statements.find((st) => offset >= st.start && offset <= st.end + 1);
  const chosen = inside ?? [...statements].reverse().find((st) => st.end <= offset) ?? statements[0];
  return chosen && { text: chosen.text, start: chosen.start, end: chosen.end };
}
