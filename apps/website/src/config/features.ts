// What's free and what needs a licence, for the pricing page and the home page. This follows
// docs/adr/0002-free-and-paid.md: on a database on your own computer everything is free; on a
// remote one, the rows marked `paid` need a licence. Change the ADR first, then this list.

export interface Feature {
  name: string;
  /** One short line under the name. */
  detail?: string;
  /** Needs a licence on remote databases. */
  paid: boolean;
  /** Not in the app yet. */
  coming?: "soon" | "planned";
}

export interface FeatureGroup {
  title: string;
  features: Feature[];
}

export const FEATURE_GROUPS: FeatureGroup[] = [
  {
    title: "Connecting",
    features: [
      { name: "Every engine", detail: "PostgreSQL, MySQL and MariaDB, SQLite, SQL Server, Oracle, MongoDB, Redis, Cassandra and DynamoDB", paid: false },
      { name: "SSH tunnels", detail: "Through a bastion host, reconnecting if the tunnel drops", paid: false },
      { name: "Passwords in your system's keychain", paid: false },
      { name: "Read-only connections and colour tags", paid: false },
    ],
  },
  {
    title: "Working with data",
    features: [
      { name: "Browse tables, collections and keys", detail: "With filters and sorting", paid: false },
      { name: "Add, change and delete rows, documents and keys", detail: "Reviewed before they're applied", paid: false },
      { name: "Query editor", detail: "SQL, MongoDB shell, Redis commands, CQL and PartiQL, with history and Cancel", paid: false },
      { name: "Change or remove existing tables and other objects", detail: "ALTER, DROP and TRUNCATE", paid: false },
    ],
  },
  {
    title: "Advanced",
    features: [
      { name: "Create databases, schemas, tables, views, indexes and other objects", detail: "In the app or with CREATE statements", paid: true },
      { name: "Import", detail: "CSV, Excel and JSON files into new or existing tables", paid: true },
      { name: "Export", detail: "CSV, Excel, JSON or SQL INSERT statements", paid: true },
      { name: "Schema compare", detail: "And the migration script that makes one schema match another", paid: true },
      { name: "ER diagrams", detail: "Exported as SVG or PNG", paid: true },
      { name: "Saved-query library", paid: true, coming: "soon" },
      { name: "AI query assistance", paid: true, coming: "soon" },
      { name: "Replication, backup and restore, and user management", paid: true, coming: "planned" },
    ],
  },
];

export const ALL_FEATURES: Feature[] = FEATURE_GROUPS.flatMap((g) => g.features);
