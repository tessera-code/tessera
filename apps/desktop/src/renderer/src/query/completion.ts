import type { SchemaCatalog } from "./catalog";
import { monaco } from "./monaco";
import { referencedTables } from "./query-model";

/** Autocomplete for table and column names, from each editor's SchemaCatalog. */

const KEYWORDS = [
  "SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "NULL", "IS", "IN", "LIKE", "ILIKE", "BETWEEN", "EXISTS",
  "JOIN", "LEFT JOIN", "INNER JOIN", "ON", "GROUP BY", "ORDER BY", "HAVING", "LIMIT", "OFFSET", "AS",
  "DISTINCT", "COUNT", "SUM", "AVG", "MIN", "MAX", "CASE", "WHEN", "THEN", "ELSE", "END",
  "INSERT INTO", "VALUES", "UPDATE", "SET", "DELETE FROM", "RETURNING", "WITH", "UNION", "UNION ALL",
  "BEGIN", "COMMIT", "ROLLBACK", "EXPLAIN", "DESC", "ASC",
];

/** Which catalog each open editor model belongs to. */
const catalogs = new Map<string, SchemaCatalog>();

export function attachCatalog(model: monaco.editor.ITextModel, catalog: SchemaCatalog): () => void {
  catalogs.set(model.uri.toString(), catalog);
  return () => catalogs.delete(model.uri.toString());
}

let registered = false;

/** Registers the completion provider for the SQL languages, once. */
export function registerCompletion(): void {
  if (registered) return;
  registered = true;
  for (const language of ["sql", "pgsql", "mysql"]) {
    monaco.languages.registerCompletionItemProvider(language, {
      triggerCharacters: ["."],
      async provideCompletionItems(model, position) {
        const catalog = catalogs.get(model.uri.toString());
        if (!catalog) return { suggestions: [] };
        const word = model.getWordUntilPosition(position);
        const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
        const before = model.getValueInRange(new monaco.Range(1, 1, position.lineNumber, word.startColumn));
        const statement = model.getValue();
        const refs = referencedTables(statement);
        const kinds = monaco.languages.CompletionItemKind;

        const tables = await catalog.listTables();

        // After "name." offer that table's columns (name is a table or its alias),
        // or the tables in that schema.
        const qualifier = /([\w$"]+)\.\s*$/.exec(before)?.[1]?.replaceAll('"', "");
        if (qualifier) {
          const table = refs.get(qualifier);
          const fields = await catalog.columnsOf(table ?? qualifier);
          if (fields.length) {
            return {
              suggestions: fields.map((f) => ({ label: f.name, kind: kinds.Field, detail: f.type, insertText: f.name, range, sortText: `0${f.name}` })),
            };
          }
          const inSchema = tables.filter((t) => t.ref.path.length >= 2 && t.ref.path[t.ref.path.length - 2] === qualifier);
          if (inSchema.length) {
            return {
              suggestions: inSchema.map((t) => ({
                label: t.name,
                kind: t.ref.kind === "view" ? kinds.Interface : kinds.Struct,
                detail: t.ref.kind,
                insertText: t.insert.slice(t.insert.lastIndexOf(".") + 1),
                range,
              })),
            };
          }
        }

        const columnLists = await Promise.all([...new Set(refs.values())].map((t) => catalog.columnsOf(t)));
        const seen = new Set<string>();
        const columns = columnLists.flat().filter((f) => !seen.has(f.name) && seen.add(f.name));
        return {
          suggestions: [
            ...columns.map((f) => ({ label: f.name, kind: kinds.Field, detail: f.type, insertText: f.name, range, sortText: `0${f.name}` })),
            ...tables.map((t) => ({
              label: t.insert,
              filterText: t.name,
              kind: t.ref.kind === "view" ? kinds.Interface : kinds.Struct,
              detail: t.ref.kind,
              insertText: t.insert,
              range,
              sortText: `1${t.insert}`,
            })),
            ...KEYWORDS.map((k) => ({ label: k, kind: kinds.Keyword, insertText: k, range, sortText: `2${k}` })),
          ],
        };
      },
    });
  }
}
