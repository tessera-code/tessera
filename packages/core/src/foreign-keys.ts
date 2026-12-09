import type { ForeignKeyInfo, ObjectRef } from "./data.js";

/** One column pair of a foreign key, as catalogs list them: a row per column. */
export interface ForeignKeyColumn {
  name: string;
  field: string;
  references: ObjectRef;
  referencedField: string;
}

/**
 * Groups catalog rows into foreign keys, by name, keeping the order the
 * rows came in. Rows must already be in column order within each key.
 */
export function groupForeignKeys(rows: Iterable<ForeignKeyColumn>): ForeignKeyInfo[] {
  const byName = new Map<string, ForeignKeyInfo>();
  for (const row of rows) {
    let key = byName.get(row.name);
    if (!key) byName.set(row.name, (key = { name: row.name, fields: [], references: row.references, referencedFields: [] }));
    key.fields.push(row.field);
    key.referencedFields.push(row.referencedField);
  }
  return [...byName.values()];
}
