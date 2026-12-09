/**
 * Schema compare: the structure of one schema (tables, their columns,
 * constraints and indexes, and views), and the differences between two.
 *
 * Adapters read a snapshot with `DatabaseAdapter.readSchema`. Definitions are
 * in the engine's own SQL and relative to the schema: objects inside it are
 * named without the schema, objects elsewhere with it. So two schemas with
 * different names but the same objects compare as equal.
 */
export interface SchemaSnapshot {
  tables: SchemaTable[];
  views: SchemaView[];
}

export interface SchemaTable {
  name: string;
  /** In the table's own order. */
  columns: SchemaColumn[];
  constraints: SchemaConstraint[];
  /** Indexes other than those behind a constraint (a primary key or unique constraint has its own). */
  indexes: SchemaIndex[];
  /** For a partitioned table, how it is partitioned, e.g. "RANGE (created_at)". */
  partitionBy?: string;
}

export interface SchemaColumn {
  name: string;
  /** The type as DDL writes it, e.g. "character varying(40)" or "serial". */
  type: string;
  nullable: boolean;
  /** The default, as an SQL expression. */
  default?: string;
  /** Set for a column the database collates differently from its type's default. */
  collation?: string;
  /** Identity columns: whether values are always generated, or only by default. */
  identity?: "always" | "by-default";
  /** Generated (computed) columns: the clause, e.g. "GENERATED ALWAYS AS (price * qty) STORED". */
  generated?: string;
}

export interface SchemaConstraint {
  name: string;
  kind: "primary-key" | "unique" | "check" | "foreign-key" | "exclusion";
  /** As DDL writes it after the name, e.g. "FOREIGN KEY (customer_id) REFERENCES customers(id)". */
  definition: string;
}

export interface SchemaIndex {
  name: string;
  unique: boolean;
  /** Everything after the table name, e.g. "USING btree (lower(email)) WHERE (active)". */
  definition: string;
}

export interface SchemaView {
  name: string;
  materialized: boolean;
  /** The view's query. */
  definition: string;
  /** Tables and views of the same schema it reads from. */
  dependsOn: string[];
}

/**
 * How an object of the source compares with the target's. A migration makes
 * the target match the source, so `added` objects are created in the target
 * and `removed` ones dropped from it.
 */
export type DiffStatus = "added" | "removed" | "changed" | "same";

export interface ItemDiff<T> {
  name: string;
  status: DiffStatus;
  /** Absent when `removed`. */
  source?: T;
  /** Absent when `added`. */
  target?: T;
}

export interface TableDiff extends ItemDiff<SchemaTable> {
  /** For tables in both schemas; empty otherwise. */
  columns: ItemDiff<SchemaColumn>[];
  constraints: ItemDiff<SchemaConstraint>[];
  indexes: ItemDiff<SchemaIndex>[];
}

export interface SchemaDiff {
  tables: TableDiff[];
  views: ItemDiff<SchemaView>[];
}

/** The statements that make the target schema match the source, from `DatabaseAdapter.migrationScript`. */
export interface MigrationScript {
  /** In the order they must run. Empty when the schemas match. */
  statements: string[];
  /** What the user should know before running it: data that is dropped, changes it can't make, … */
  warnings: string[];
}

/** JSON with object keys sorted, so equal values give equal text whatever their key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/**
 * Pairs items by name. Items only in the source come first in the source's
 * order, then the rest, so the result reads like the source.
 */
function pairByName<T extends { name: string }>(source: readonly T[], target: readonly T[], same: (a: T, b: T) => boolean): ItemDiff<T>[] {
  const targets = new Map(target.map((t) => [t.name, t]));
  const result: ItemDiff<T>[] = source.map((s) => {
    const t = targets.get(s.name);
    if (!t) return { name: s.name, status: "added", source: s };
    return { name: s.name, status: same(s, t) ? "same" : "changed", source: s, target: t };
  });
  const sourceNames = new Set(source.map((s) => s.name));
  for (const t of target) if (!sourceNames.has(t.name)) result.push({ name: t.name, status: "removed", target: t });
  return result;
}

const equal = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/**
 * Compares two snapshots by object name. A renamed object shows as one
 * removed and one added. Column order is ignored, since most engines can't
 * reorder columns. Constraints, indexes and views are compared by their
 * definitions, so the engine must write equal objects the same way (as
 * `readSchema` does).
 */
export function diffSchemas(source: SchemaSnapshot, target: SchemaSnapshot): SchemaDiff {
  const tables = pairByName(source.tables, target.tables, () => false).map((item): TableDiff => {
    if (!item.source || !item.target) return { ...item, columns: [], constraints: [], indexes: [] };
    const columns = pairByName(item.source.columns, item.target.columns, equal);
    const constraints = pairByName(item.source.constraints, item.target.constraints, equal);
    const indexes = pairByName(item.source.indexes, item.target.indexes, equal);
    const changed =
      (item.source.partitionBy ?? null) !== (item.target.partitionBy ?? null) ||
      [...columns, ...constraints, ...indexes].some((d) => d.status !== "same");
    return { ...item, status: changed ? "changed" : "same", columns, constraints, indexes };
  });
  const views = pairByName(source.views, target.views, (a, b) => a.materialized === b.materialized && a.definition === b.definition);
  return { tables, views };
}

/** Whether a migration has anything to do. */
export function hasDifferences(diff: SchemaDiff): boolean {
  return [...diff.tables, ...diff.views].some((d) => d.status !== "same");
}

/** A short account of how a table differs, e.g. "1 column added, 2 indexes changed". */
export function describeTableDiff(diff: TableDiff): string {
  if (diff.status !== "changed") return "";
  const parts: string[] = [];
  const count = (items: ItemDiff<unknown>[], noun: string, plural: string) => {
    for (const status of ["added", "removed", "changed"] as const) {
      const n = items.filter((i) => i.status === status).length;
      if (n > 0) parts.push(`${n} ${n === 1 ? noun : plural} ${status}`);
    }
  };
  count(diff.columns, "column", "columns");
  count(diff.constraints, "constraint", "constraints");
  count(diff.indexes, "index", "indexes");
  if ((diff.source?.partitionBy ?? null) !== (diff.target?.partitionBy ?? null)) parts.push("partitioning changed");
  return parts.join(", ");
}
