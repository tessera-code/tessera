import type { AdapterCapabilities, EngineId, FieldInfo, Namespace, ObjectRef } from "@tessera/core";
import { api } from "../api";
import { plainRef } from "../navigator/useObjectTree";
import { qualifiedName } from "./query-model";

/**
 * Table and column names for autocomplete. Each connection gets a catalog
 * that loads its objects once (the default database, and up to
 * MAX_CONTAINERS schemas in it) and columns per table as queries use them.
 * Kept apart from Monaco so creating one doesn't load the editor.
 */

const MAX_CONTAINERS = 30;
const TABLE_KINDS = new Set<ObjectRef["kind"]>(["table", "view", "collection"]);

export interface CatalogTable {
  ref: ObjectRef;
  name: string;
  /** How to write it in a query (see `qualifiedName`). */
  insert: string;
}

export class SchemaCatalog {
  private tables?: Promise<CatalogTable[]>;
  private readonly columns = new Map<string, Promise<FieldInfo[]>>();

  constructor(
    private readonly connectionId: string,
    private readonly engine: EngineId | undefined,
    private readonly capabilities: AdapterCapabilities | undefined,
    private readonly database: string | undefined,
  ) {}

  listTables(): Promise<CatalogTable[]> {
    this.tables ??= this.load().catch(() => {
      this.tables = undefined; // try again next time
      return [];
    });
    return this.tables;
  }

  private async load(): Promise<CatalogTable[]> {
    const roots = await api.db.listNamespaces(this.connectionId);
    // Engines without databases (SQLite) list their tables at the top level.
    const found: Namespace[] = roots.filter((r) => TABLE_KINDS.has(r.kind));
    const db = roots.find((r) => r.path[0] === this.database) ?? roots.find((r) => !TABLE_KINDS.has(r.kind));
    if (!db) return toTables(found, this.engine, this.capabilities);
    const children = await api.db.listNamespaces(this.connectionId, plainRef(db));
    const containers = children.filter((c) => c.hasChildren && !TABLE_KINDS.has(c.kind)).slice(0, MAX_CONTAINERS);
    found.push(...children.filter((c) => TABLE_KINDS.has(c.kind)));
    const nested = await Promise.all(containers.map((c) => api.db.listNamespaces(this.connectionId, plainRef(c)).catch(() => [])));
    found.push(...nested.flat().filter((c) => TABLE_KINDS.has(c.kind)));
    return toTables(found, this.engine, this.capabilities);
  }

  /** Columns of the table a query calls `name` (e.g. `orders` or `shop.orders`). */
  async columnsOf(name: string): Promise<FieldInfo[]> {
    const tables = await this.listTables();
    const wanted = name.toLowerCase();
    const table =
      tables.find((t) => t.insert.replaceAll('"', "").toLowerCase() === wanted) ??
      tables.find((t) => t.ref.path.slice(-2).join(".").toLowerCase() === wanted) ??
      tables.find((t) => t.name.toLowerCase() === wanted);
    if (!table) return [];
    const key = JSON.stringify(table.ref.path);
    let pending = this.columns.get(key);
    if (!pending) {
      pending = api.db.describe(this.connectionId, table.ref).then(
        (info) => info.fields,
        () => {
          this.columns.delete(key);
          return [];
        },
      );
      this.columns.set(key, pending);
    }
    return pending;
  }
}

function toTables(found: Namespace[], engine: EngineId | undefined, capabilities: AdapterCapabilities | undefined): CatalogTable[] {
  return found.map((ref) => ({
    ref: plainRef(ref),
    name: ref.path[ref.path.length - 1]!,
    insert: qualifiedName(ref, engine, capabilities),
  }));
}
