import { TesseraError, type SchemaColumn, type SchemaConstraint, type SchemaSnapshot, type SchemaTable, type SchemaView } from "@tessera/core";
import type { ClientBase } from "pg";
import { ident } from "./sql.js";

const CONSTRAINT_KINDS: Record<string, SchemaConstraint["kind"]> = {
  p: "primary-key",
  u: "unique",
  c: "check",
  f: "foreign-key",
  x: "exclusion",
};

const SERIALS: Record<string, string> = { integer: "serial", bigint: "bigserial", smallint: "smallserial" };

/**
 * Reads the structure of one schema: its tables (with their columns,
 * constraints and indexes) and views. Partitions, sequences, functions and
 * types aren't included.
 *
 * Postgres writes definitions with names relative to `search_path`, so the
 * schema is put alone on the path while reading: objects in it then appear
 * without the schema name, and everything else with it. A column that owns
 * the sequence of its default (one made with `serial`) reads as serial.
 */
export async function readSchema(client: ClientBase, schema: string): Promise<SchemaSnapshot> {
  await client.query("BEGIN READ ONLY");
  try {
    const snapshot = await readInTransaction(client, schema);
    await client.query("COMMIT");
    return snapshot;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  }
}

async function readInTransaction(client: ClientBase, schema: string): Promise<SchemaSnapshot> {
  const found = await client.query<{ oid: number }>("SELECT oid FROM pg_namespace WHERE nspname = $1", [schema]);
  const oid = found.rows[0]?.oid;
  if (oid === undefined) throw new TesseraError("not-found", `Schema "${schema}" doesn't exist.`);
  await client.query("SELECT set_config('search_path', $1, true)", [ident(schema)]);

  // Regular and partitioned tables, but not partitions, which belong to their parent.
  const tablesOf = "c.relnamespace = $1 AND c.relkind IN ('r', 'p') AND NOT c.relispartition";
  const tables = await client.query<{ name: string; partition_by: string | null }>(
    `SELECT c.relname AS name, CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS partition_by
     FROM pg_class c WHERE ${tablesOf} ORDER BY c.relname`,
    [oid],
  );
  const columns = await client.query<{
    table: string;
    name: string;
    type: string;
    nullable: boolean;
    default: string | null;
    collation: string | null;
    identity: string;
    generated: string;
    owns_sequence: boolean;
  }>(
    `SELECT c.relname AS table, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
            NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS default,
            CASE WHEN a.attcollation <> t.typcollation THEN
              (SELECT CASE WHEN cn.nspname = 'pg_catalog' THEN quote_ident(co.collname) ELSE quote_ident(cn.nspname) || '.' || quote_ident(co.collname) END
               FROM pg_collation co JOIN pg_namespace cn ON cn.oid = co.collnamespace WHERE co.oid = a.attcollation)
            END AS collation,
            a.attidentity AS identity, a.attgenerated AS generated,
            EXISTS (SELECT 1 FROM pg_depend dep JOIN pg_class s ON s.oid = dep.objid
                    WHERE dep.refobjid = c.oid AND dep.refobjsubid = a.attnum AND dep.classid = 'pg_class'::regclass
                      AND s.relkind = 'S' AND dep.deptype = 'a') AS owns_sequence
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_type t ON t.oid = a.atttypid
     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE ${tablesOf} AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY c.relname, a.attnum`,
    [oid],
  );
  // NOT NULL constraints (contype 'n' since Postgres 18) show as column nullability instead.
  const constraints = await client.query<{ table: string; name: string; type: string; definition: string }>(
    `SELECT c.relname AS table, con.conname AS name, con.contype AS type, pg_get_constraintdef(con.oid, true) AS definition
     FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid
     WHERE ${tablesOf} AND con.contype IN ('p', 'u', 'c', 'f', 'x')
     ORDER BY c.relname, CASE con.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'c' THEN 2 WHEN 'x' THEN 3 ELSE 4 END, con.conname`,
    [oid],
  );
  // Indexes behind a primary key, unique or exclusion constraint come with the constraint.
  const indexes = await client.query<{ table: string; name: string; unique: boolean; definition: string; qualified: string }>(
    `SELECT c.relname AS table, ic.relname AS name, i.indisunique AS unique, pg_get_indexdef(i.indexrelid) AS definition,
            quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS qualified
     FROM pg_index i
     JOIN pg_class ic ON ic.oid = i.indexrelid
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${tablesOf}
       AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid AND con.conrelid = i.indrelid AND con.contype IN ('p', 'u', 'x'))
     ORDER BY c.relname, ic.relname`,
    [oid],
  );
  const views = await client.query<{ name: string; materialized: boolean; definition: string; depends_on: string[] }>(
    `SELECT c.relname AS name, c.relkind = 'm' AS materialized, pg_get_viewdef(c.oid, true) AS definition,
            -- As text[]: node-postgres doesn't parse name[].
            ARRAY(SELECT DISTINCT ref.relname::text
                  FROM pg_rewrite r
                  JOIN pg_depend dep ON dep.objid = r.oid AND dep.classid = 'pg_rewrite'::regclass AND dep.refclassid = 'pg_class'::regclass
                  JOIN pg_class ref ON ref.oid = dep.refobjid
                  WHERE r.ev_class = c.oid AND ref.oid <> c.oid AND ref.relnamespace = c.relnamespace
                  ORDER BY 1) AS depends_on
     FROM pg_class c WHERE c.relnamespace = $1 AND c.relkind IN ('v', 'm')
     ORDER BY c.relname`,
    [oid],
  );

  const byTable = new Map<string, SchemaTable>(
    tables.rows.map((r) => [r.name, { name: r.name, columns: [], constraints: [], indexes: [], ...(r.partition_by ? { partitionBy: r.partition_by } : {}) }]),
  );
  for (const r of columns.rows) byTable.get(r.table)?.columns.push(toColumn(r));
  for (const r of constraints.rows) {
    const kind = CONSTRAINT_KINDS[r.type];
    if (kind) byTable.get(r.table)?.constraints.push({ name: r.name, kind, definition: r.definition });
  }
  for (const r of indexes.rows) {
    // "CREATE INDEX name ON [ONLY] schema.table USING …": keep what follows the table, so it doesn't name the schema.
    const marker = `${r.qualified} `;
    const at = r.definition.indexOf(marker);
    const definition = at < 0 ? r.definition : r.definition.slice(at + marker.length);
    byTable.get(r.table)?.indexes.push({ name: r.name, unique: r.unique, definition });
  }

  return {
    tables: [...byTable.values()],
    views: views.rows.map(
      (r): SchemaView => ({ name: r.name, materialized: r.materialized, definition: trimDefinition(r.definition), dependsOn: r.depends_on }),
    ),
  };
}

function toColumn(r: {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  collation: string | null;
  identity: string;
  generated: string;
  owns_sequence: boolean;
}): SchemaColumn {
  const column: SchemaColumn = { name: r.name, type: r.type, nullable: r.nullable };
  if (r.collation) column.collation = r.collation;
  if (r.identity === "a" || r.identity === "d") {
    column.identity = r.identity === "a" ? "always" : "by-default";
  } else if (r.generated && r.default !== null) {
    column.generated = `GENERATED ALWAYS AS (${r.default}) ${r.generated === "s" ? "STORED" : "VIRTUAL"}`;
  } else if (r.owns_sequence && r.default?.startsWith("nextval(") && SERIALS[r.type]) {
    column.type = SERIALS[r.type]!;
  } else if (r.default !== null) {
    column.default = r.default;
  }
  return column;
}

/** pg_get_viewdef's text, without the leading space and trailing semicolon. */
function trimDefinition(text: string): string {
  return text.trim().replace(/;$/, "");
}
