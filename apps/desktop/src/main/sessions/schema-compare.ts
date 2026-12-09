import { describeTableDiff, type ItemDiff, type MigrationScript, type SchemaDiff, type SchemaTable, type SchemaView } from "@tessera/core";
import type { ComparedObject, SchemaComparison } from "../../shared/ipc";

/** What building a comparison needs from the engine's adapter. */
export interface SchemaSql {
  objectDdl(object: { table: SchemaTable } | { view: SchemaView }): string;
}

/** Statements a migration script wraps around its changes (see the Postgres adapter's migration.ts). */
const FRAME = /^(?:BEGIN|COMMIT|SET LOCAL\b)/i;

const byName = <T extends { name: string }>(a: T, b: T): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * Turns a diff and its migration script into what the UI shows: each object
 * with its DDL on both sides, and the script as text with a header saying
 * what it does. `source` and `target` name the two schemas for that header.
 */
export function buildComparison(sql: SchemaSql, diff: SchemaDiff, migration: MigrationScript, names: { source: string; target: string }, now = new Date()): SchemaComparison {
  const ddl = (item: ItemDiff<SchemaTable> | ItemDiff<SchemaView>, kind: "table" | "view") => {
    const of = (side: SchemaTable | SchemaView | undefined) =>
      side === undefined ? undefined : sql.objectDdl(kind === "table" ? { table: side as SchemaTable } : { view: side as SchemaView });
    const sourceDdl = of(item.source);
    const targetDdl = of(item.target);
    return { ...(sourceDdl === undefined ? {} : { sourceDdl }), ...(targetDdl === undefined ? {} : { targetDdl }) };
  };
  const objects: ComparedObject[] = [
    ...[...diff.tables].sort(byName).map((t): ComparedObject => ({ kind: "table", name: t.name, status: t.status, summary: describeTableDiff(t), ...ddl(t, "table") })),
    ...[...diff.views].sort(byName).map((v): ComparedObject => ({ kind: "view", name: v.name, status: v.status, summary: "", ...ddl(v, "view") })),
  ];

  const statements = migration.statements.filter((s) => !FRAME.test(s)).length;
  const header = [
    `-- Makes ${names.target} match ${names.source}.`,
    `-- Made by Tessera on ${now.toISOString().slice(0, 16).replace("T", " ")} UTC. Review it before running it.`,
  ];
  if (migration.warnings.length) header.push("--", "-- Warnings:", ...migration.warnings.map((w) => `--   * ${w}`));
  if (statements === 0) header.push("--", "-- There is nothing to run: the schemas match.");
  const script = [header.join("\n"), ...migration.statements].join("\n\n") + "\n";
  return { objects, script, statements, warnings: migration.warnings };
}
