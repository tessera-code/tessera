import type { DataRecord, FieldInfo } from "@tessera/core";

export interface Table {
  fields: FieldInfo[];
  keyFields: string[];
  rows: DataRecord[];
}

const field = (name: string, type: string, extra: Partial<FieldInfo> = {}): FieldInfo => ({
  name,
  type,
  nullable: true,
  isPrimaryKey: false,
  ...extra,
});

const FIRST = ["Ada", "Grace", "Alan", "Linus", "Margaret", "Dennis", "Barbara", "Ken", "Frances", "Edsger"];
const LAST = ["Lovelace", "Hopper", "Turing", "Torvalds", "Hamilton", "Ritchie", "Liskov", "Thompson", "Allen", "Dijkstra"];
const STATUSES = ["pending", "paid", "shipped", "cancelled"];

/** Fresh sample data: database "demo" with 250 customers and 1,000 orders. Deterministic. */
export function seedDatabases(): Map<string, Map<string, Table>> {
  const customers: Table = {
    fields: [
      field("id", "integer", { nullable: false, isPrimaryKey: true }),
      field("name", "text", { nullable: false }),
      field("email", "text"),
      field("created_at", "timestamp", { nullable: false }),
    ],
    keyFields: ["id"],
    rows: Array.from({ length: 250 }, (_, i) => {
      const first = FIRST[i % FIRST.length]!;
      const last = LAST[Math.floor(i / FIRST.length) % LAST.length]!;
      return {
        id: i + 1,
        name: `${first} ${last}`,
        email: i % 7 === 0 ? null : `${first}.${last}${i}@example.com`.toLowerCase(),
        created_at: new Date(Date.UTC(2025, 0, 1) + i * 36e5 * 7).toISOString(),
      };
    }),
  };

  const orders: Table = {
    fields: [
      field("id", "integer", { nullable: false, isPrimaryKey: true }),
      field("customer_id", "integer", { nullable: false }),
      field("total", "numeric(10,2)", { nullable: false }),
      field("status", "text", { nullable: false }),
    ],
    keyFields: ["id"],
    rows: Array.from({ length: 1000 }, (_, i) => ({
      id: i + 1,
      customer_id: (i * 37) % 250 + 1,
      total: Math.round(((i * 7919) % 50000) + 99) / 100,
      status: STATUSES[i % STATUSES.length],
    })),
  };

  return new Map([["demo", new Map([["customers", customers], ["orders", orders]])]]);
}
