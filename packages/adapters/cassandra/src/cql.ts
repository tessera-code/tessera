import { analyzeSql, splitSql, type StatementAnalysis } from "@tessera/core";

/**
 * CQL as the query editor runs it: statements split and classified as SQL
 * is (see `analyzeSql`), with what CQL adds. `//` starts a comment, $$…$$
 * quotes a function body, `USE ks` only changes the session's keyspace,
 * LIST (roles, permissions) reads, and a BEGIN BATCH … APPLY BATCH block is
 * one statement, though its parts end in semicolons.
 */
export function analyzeCql(text: string): StatementAnalysis[] {
  const cql = slashCommentsAsDashes(text);
  const pieces = splitSql(cql, DIALECT);
  const analyses = analyzeSql(cql, DIALECT);
  const statements: StatementAnalysis[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!;
    const analysis = analyses[i]!;
    const batch = BATCH_START.exec(analysis.text);
    if (!batch) {
      statements.push(adjust(analysis));
      continue;
    }
    // Every part up to APPLY BATCH (or the end) is the batch's.
    let last = i;
    while (last < pieces.length - 1 && !BATCH_END.test(analyses[last]!.text)) last++;
    const parts = analyses.slice(i, last + 1).map((a, j) => (j === 0 ? a.text.slice(batch[0].length) : a.text).replace(BATCH_END, "").trim());
    const destructive = parts
      .filter(Boolean)
      .flatMap((part) => analyzeSql(part, DIALECT))
      .find((a) => a.destructive)?.destructive;
    const statement: StatementAnalysis = { text: cql.slice(piece.start, pieces[last]!.end).trim(), command: "BATCH", kind: "write" };
    if (destructive) statement.destructive = destructive;
    statements.push(statement);
    i = last;
  }
  return statements;
}

const DIALECT = { dollarQuotes: true };
const BATCH_START = /^BEGIN\s+(?:(?:UNLOGGED|COUNTER)\s+)?BATCH\b/i;
const BATCH_END = /\bAPPLY\s+BATCH\s*;?\s*$/i;

function adjust(analysis: StatementAnalysis): StatementAnalysis {
  if (analysis.command === "USE") return { ...analysis, kind: "control" };
  if (analysis.command === "LIST") return { ...analysis, kind: "read" };
  return analysis;
}

/**
 * `text` with each `//` comment turned into a `--` one, which the SQL
 * splitter knows. Strings, quoted names and $$ bodies are left alone, and
 * the length doesn't change.
 */
export function slashCommentsAsDashes(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const close = c === "'" ? "'" : c === '"' ? '"' : text.startsWith("$$", i) ? "$$" : text.startsWith("--", i) ? "\n" : text.startsWith("/*", i) ? "*/" : undefined;
    if (close) {
      const from = i + (close === "$$" || close === "*/" ? 2 : 1);
      let end = text.indexOf(close, from);
      // A doubled quote inside a string is an escaped quote, not its end.
      while ((close === "'" || close === '"') && end >= 0 && text[end + 1] === close) end = text.indexOf(close, end + 2);
      const stop = end < 0 ? text.length : end + close.length;
      out += text.slice(i, stop);
      i = stop;
    } else if (text.startsWith("//", i)) {
      out += "--";
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}
