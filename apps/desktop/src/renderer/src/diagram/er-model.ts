import type { AdapterCapabilities, FieldInfo, ObjectInfo, ObjectRef } from "@tessera/core";

/**
 * The data behind an ER diagram: the tables of one schema (or database), and
 * the foreign keys between them. Pure, so it can be tested without a screen.
 */

export interface DiagramTable {
  /** The table's path as JSON: unique, and what the diagram's links point at. */
  id: string;
  ref: ObjectRef;
  name: string;
  fields: FieldInfo[];
}

/** A foreign key between two tables in the diagram: `from`'s `fields` refer to `to`'s `referencedFields`. */
export interface DiagramLink {
  id: string;
  name: string;
  from: string;
  to: string;
  fields: string[];
  referencedFields: string[];
}

export interface Diagram {
  tables: DiagramTable[];
  links: DiagramLink[];
  /** Foreign keys to tables left out of the diagram or in another schema. */
  hiddenLinks: number;
}

export const tableKey = (ref: ObjectRef): string => JSON.stringify(ref.path);

/**
 * Whether the navigator node `ref` holds tables directly, so it can have an
 * ER diagram: a schema, or a database on engines without schemas. SQLite's
 * tables have no parent node at all: see `ROOT`.
 */
export function canDiagram(ref: ObjectRef, capabilities: AdapterCapabilities | undefined): boolean {
  if (capabilities?.model !== "relational") return false;
  return ref.kind === "schema" || (ref.kind === "database" && !capabilities.schemas);
}

/** The whole connection, for engines whose tables sit at the top of the tree (SQLite). */
export const ROOT: ObjectRef = { path: [], kind: "database" };

/** `other`'s name as seen from `from`: without the database or schema they share. */
export function relativeName(from: ObjectRef, other: ObjectRef): string {
  let shared = 0;
  while (shared < other.path.length - 1 && from.path[shared] === other.path[shared]) shared++;
  return other.path.slice(shared).join(".");
}

/** The diagram of the described tables whose keys are in `include` (all of them when it's omitted). */
export function buildDiagram(container: ObjectRef, described: ObjectInfo[], include?: ReadonlySet<string>): Diagram {
  const shown = described.filter((info) => !include || include.has(tableKey(info.ref)));
  const ids = new Set(shown.map((info) => tableKey(info.ref)));
  const links: DiagramLink[] = [];
  let hiddenLinks = 0;
  for (const info of shown) {
    const from = tableKey(info.ref);
    for (const key of info.foreignKeys ?? []) {
      const to = tableKey(key.references);
      if (!ids.has(to)) {
        hiddenLinks++;
        continue;
      }
      links.push({ id: `${from}/${key.name}`, name: key.name, from, to, fields: key.fields, referencedFields: key.referencedFields });
    }
  }
  return {
    tables: shown.map((info) => ({ id: tableKey(info.ref), ref: info.ref, name: relativeName(container, info.ref), fields: info.fields })),
    links,
    hiddenLinks,
  };
}

/** Tables linked to `id` by a foreign key either way, `id` included. */
export function neighbours(diagram: Diagram, id: string): Set<string> {
  const out = new Set([id]);
  for (const link of diagram.links) {
    if (link.from === id) out.add(link.to);
    if (link.to === id) out.add(link.from);
  }
  return out;
}

/** Shown in the status line, e.g. "12 tables, 15 relationships". */
export function describeDiagram(diagram: Diagram): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const parts = [plural(diagram.tables.length, "table"), plural(diagram.links.length, "relationship")];
  if (diagram.hiddenLinks > 0) parts.push(`${plural(diagram.hiddenLinks, "foreign key")} to tables not shown`);
  return parts.join(", ");
}

/** A file name for an exported diagram, e.g. "shop.public ER diagram.svg". */
export function exportName(connectionName: string, container: ObjectRef, extension: string): string {
  const base = container.path.length > 0 ? container.path.join(".") : connectionName;
  return `${base.replace(/[\\/:*?"<>|]+/g, "_")} ER diagram.${extension}`;
}
