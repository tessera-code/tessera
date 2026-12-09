import type {
  ItemDiff,
  MigrationScript,
  SchemaColumn,
  SchemaConstraint,
  SchemaDiff,
  SchemaIndex,
  SchemaTable,
  SchemaView,
  TableDiff,
} from "@tessera/core";
import { ident } from "./sql.js";

/**
 * Schema compare for Postgres: DDL for one object, and the script that makes
 * a schema match another.
 *
 * Snapshots name objects relative to their schema (see `readSchema`), so the
 * script sets `search_path` to the target schema and then names objects
 * without it, just as the snapshot does. It runs as one transaction (DDL is
 * transactional in Postgres): either every change happens or none does.
 */

const SERIAL = /^(?:small|big)?serial$/;

function columnDdl(column: SchemaColumn): string {
  let ddl = `${ident(column.name)} ${column.type}`;
  if (column.collation) ddl += ` COLLATE ${column.collation}`;
  if (column.generated) ddl += ` ${column.generated}`;
  else if (column.identity) ddl += ` GENERATED ${column.identity === "always" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`;
  else if (column.default !== undefined) ddl += ` DEFAULT ${column.default}`;
  if (!column.nullable) ddl += " NOT NULL";
  return ddl;
}

const constraintDdl = (c: SchemaConstraint): string => `CONSTRAINT ${ident(c.name)} ${c.definition}`;

const indexDdl = (table: string, index: SchemaIndex): string =>
  `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${ident(index.name)} ON ${ident(table)} ${index.definition};`;

/** CREATE TABLE with its columns and constraints (foreign keys only when asked: a script adds them last). */
function createTable(table: SchemaTable, foreignKeys: boolean): string {
  const lines = [
    ...table.columns.map(columnDdl),
    ...table.constraints.filter((c) => foreignKeys || c.kind !== "foreign-key").map(constraintDdl),
  ];
  const body = lines.length ? `\n${lines.map((l) => `    ${l}`).join(",\n")}\n` : "";
  return `CREATE TABLE ${ident(table.name)} (${body})${table.partitionBy ? ` PARTITION BY ${table.partitionBy}` : ""};`;
}

const createView = (view: SchemaView): string =>
  `CREATE ${view.materialized ? "MATERIALIZED " : ""}VIEW ${ident(view.name)} AS\n${view.definition};`;

const dropView = (view: SchemaView): string => `DROP ${view.materialized ? "MATERIALIZED " : ""}VIEW ${ident(view.name)};`;

/** The DDL that creates a table (with its indexes) or a view, for reading. */
export function objectDdl(object: { table: SchemaTable } | { view: SchemaView }): string {
  if ("view" in object) return createView(object.view);
  const { table } = object;
  return [createTable(table, true), ...table.indexes.map((i) => indexDdl(table.name, i))].join("\n");
}

const alter = (table: string, action: string): string => `ALTER TABLE ${ident(table)} ${action};`;

/**
 * Orders views so each comes after the views it reads from. Views in a cycle
 * (which Postgres doesn't allow) keep their order.
 */
function byDependency(views: SchemaView[]): SchemaView[] {
  const byName = new Map(views.map((v) => [v.name, v]));
  const done = new Set<string>();
  const visiting = new Set<string>();
  const ordered: SchemaView[] = [];
  const visit = (view: SchemaView) => {
    if (done.has(view.name) || visiting.has(view.name)) return;
    visiting.add(view.name);
    for (const name of view.dependsOn) {
      const dependency = byName.get(name);
      if (dependency) visit(dependency);
    }
    visiting.delete(view.name);
    done.add(view.name);
    ordered.push(view);
  };
  views.forEach(visit);
  return ordered;
}

/** The statements that change one column of a table in both schemas. */
function alterColumn(table: string, diff: ItemDiff<SchemaColumn>, warnings: string[]): string[] {
  const from = diff.target!;
  const to = diff.source!;
  const column = ident(diff.name);
  const where = `${table}.${diff.name}`;

  // A generated column's expression can't be changed in place.
  if (from.generated !== to.generated) {
    if (!from.generated) warnings.push(`Column ${where} becomes a generated column: it is dropped and added again, which deletes its data.`);
    return [alter(table, `DROP COLUMN ${column}`), alter(table, `ADD COLUMN ${columnDdl(to)}`)];
  }
  if (from.type !== to.type && (SERIAL.test(from.type) || SERIAL.test(to.type))) {
    warnings.push(`Column ${where} changes from ${from.type} to ${to.type}, which needs a sequence created or dropped. Change it by hand.`);
    return [];
  }

  const statements: string[] = [];
  const action = (text: string) => statements.push(alter(table, `ALTER COLUMN ${column} ${text}`));
  if (from.identity && !to.identity) action("DROP IDENTITY");
  if (from.type !== to.type || from.collation !== to.collation) {
    const collate = to.collation ? ` COLLATE ${to.collation}` : "";
    action(`TYPE ${to.type}${collate} USING ${column}::${to.type}`);
    if (from.type !== to.type) warnings.push(`Column ${where} changes type from ${from.type} to ${to.type}. This fails if a value can't be converted.`);
  }
  if (!to.identity && from.default !== to.default) action(to.default === undefined ? "DROP DEFAULT" : `SET DEFAULT ${to.default}`);
  if (from.nullable !== to.nullable) {
    action(to.nullable ? "DROP NOT NULL" : "SET NOT NULL");
    if (!to.nullable) warnings.push(`Column ${where} becomes NOT NULL. This fails if any row has a NULL there.`);
  }
  const generated = (identity: SchemaColumn["identity"]) => (identity === "always" ? "ALWAYS" : "BY DEFAULT");
  if (to.identity && !from.identity) {
    if (from.default !== undefined) action("DROP DEFAULT");
    action(`ADD GENERATED ${generated(to.identity)} AS IDENTITY`);
  } else if (to.identity && from.identity && to.identity !== from.identity) {
    action(`SET GENERATED ${generated(to.identity)}`);
  }
  return statements;
}

const isForeignKey = (c: ItemDiff<SchemaConstraint>): boolean => (c.source ?? c.target)!.kind === "foreign-key";
const isRemovedOrChanged = (d: ItemDiff<unknown>): boolean => d.status === "removed" || d.status === "changed";
const isAddedOrChanged = (d: ItemDiff<unknown>): boolean => d.status === "added" || d.status === "changed";

/**
 * The statements that make `schema` match the diff's source, in an order
 * that works: views and foreign keys that are in the way are dropped first,
 * and added back once everything they refer to exists.
 */
export function migrationScript(diff: SchemaDiff, schema: string): MigrationScript {
  const warnings: string[] = [];
  const kept = diff.tables.filter((t) => t.status === "changed");
  const added = diff.tables.filter((t) => t.status === "added").map((t) => t.source!);
  const removed = diff.tables.filter((t) => t.status === "removed").map((t) => t.target!);

  // Views: the ones that change or go are dropped, and so is any view that
  // reads from them, or from a table that changes (Postgres won't alter a
  // column a view uses). Those that remain in the source are created again.
  const targetViews = diff.views.flatMap((v) => (v.target ? [v.target] : []));
  const sourceViews = new Map(diff.views.flatMap((v) => (v.source ? [[v.name, v.source] as const] : [])));
  const dropped = new Set([...diff.views.filter(isRemovedOrChanged).map((v) => v.name), ...kept.map((t) => t.name), ...removed.map((t) => t.name)]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const view of targetViews) {
      if (!dropped.has(view.name) && view.dependsOn.some((d) => dropped.has(d))) {
        dropped.add(view.name);
        grew = true;
      }
    }
  }
  const viewsToDrop = byDependency(targetViews.filter((v) => dropped.has(v.name))).reverse();
  const viewsToCreate = byDependency(
    [...sourceViews.values()].filter((v) => diff.views.find((d) => d.name === v.name)?.status === "added" || dropped.has(v.name)),
  );

  const statements: string[] = [];
  statements.push(...viewsToDrop.map(dropView));

  // Constraints and indexes that go or change, foreign keys first (they may depend on a unique key that changes).
  for (const table of kept) {
    for (const c of table.constraints.filter((c) => isRemovedOrChanged(c) && isForeignKey(c))) statements.push(alter(table.name, `DROP CONSTRAINT ${ident(c.name)}`));
  }
  for (const table of kept) {
    for (const c of table.constraints.filter((c) => isRemovedOrChanged(c) && !isForeignKey(c))) statements.push(alter(table.name, `DROP CONSTRAINT ${ident(c.name)}`));
    for (const i of table.indexes.filter(isRemovedOrChanged)) statements.push(`DROP INDEX ${ident(i.name)};`);
  }

  if (removed.length) {
    // One statement, so foreign keys between the dropped tables don't get in the way.
    statements.push(`DROP TABLE ${removed.map((t) => ident(t.name)).join(", ")};`);
    for (const table of removed) warnings.push(`Table ${table.name} is dropped, with all its data.`);
  }

  for (const table of kept) statements.push(...alterTable(table, warnings));

  for (const table of added) statements.push(createTable(table, false));
  for (const table of kept) {
    for (const c of table.constraints.filter((c) => isAddedOrChanged(c) && !isForeignKey(c))) statements.push(alter(table.name, `ADD ${constraintDdl(c.source!)}`));
  }
  for (const table of added) statements.push(...table.indexes.map((i) => indexDdl(table.name, i)));
  for (const table of kept) statements.push(...table.indexes.filter(isAddedOrChanged).map((i) => indexDdl(table.name, i.source!)));

  for (const table of added) {
    for (const c of table.constraints.filter((c) => c.kind === "foreign-key")) statements.push(alter(table.name, `ADD ${constraintDdl(c)}`));
  }
  for (const table of kept) {
    for (const c of table.constraints.filter((c) => isAddedOrChanged(c) && isForeignKey(c))) statements.push(alter(table.name, `ADD ${constraintDdl(c.source!)}`));
  }

  statements.push(...viewsToCreate.map(createView));
  const materialized = viewsToCreate.filter((v) => v.materialized);
  if (materialized.length) warnings.push(`Materialized views are created with their data, and without their indexes: ${materialized.map((v) => v.name).join(", ")}.`);

  // Differences it can't make (see the warnings) leave nothing to run.
  if (statements.length === 0) return { statements: [], warnings };
  return {
    statements: ["BEGIN;", `SET LOCAL search_path TO ${ident(schema)};`, ...statements, "COMMIT;"],
    warnings,
  };
}

/** Column changes to a table in both schemas, and its partitioning (which can't change in place). */
function alterTable(table: TableDiff, warnings: string[]): string[] {
  const statements: string[] = [];
  const from = table.target!;
  const to = table.source!;
  if ((from.partitionBy ?? null) !== (to.partitionBy ?? null)) {
    warnings.push(`Table ${table.name} is partitioned differently (${to.partitionBy ?? "not partitioned"}). Postgres can't change that in place: recreate the table by hand.`);
  }
  for (const c of table.columns.filter((c) => c.status === "removed")) {
    statements.push(alter(table.name, `DROP COLUMN ${ident(c.name)}`));
    warnings.push(`Column ${table.name}.${c.name} is dropped, with its data.`);
  }
  for (const c of table.columns.filter((c) => c.status === "added")) {
    const column = c.source!;
    statements.push(alter(table.name, `ADD COLUMN ${columnDdl(column)}`));
    if (!column.nullable && column.default === undefined && !column.identity && !column.generated && !SERIAL.test(column.type)) {
      warnings.push(`Column ${table.name}.${c.name} is added as NOT NULL without a default. This fails if the table has rows.`);
    }
  }
  for (const c of table.columns.filter((c) => c.status === "changed")) statements.push(...alterColumn(table.name, c, warnings));
  return statements;
}
