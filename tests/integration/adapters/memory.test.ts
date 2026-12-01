import memoryAdapter, { MemoryAdapter } from "@tessera/adapter-memory";
import { defineAdapterContract } from "../src/contract.js";
import { CONTRACT_ROWS, CONTRACT_TABLE } from "../src/dataset.js";

// The in-memory fake needs no container; it keeps the contract suite itself honest.
defineAdapterContract("memory", async () => ({
  factory: memoryAdapter,
  config: {
    id: "00000000-0000-4000-8000-000000000001",
    name: "Contract (memory)",
    engine: "memory",
    options: { requirePassword: true },
    readOnly: false,
  },
  secret: "memory",
  wrongSecret: "not-the-password",
  target: { path: ["contract", CONTRACT_TABLE], kind: "table" },
  async reset(adapter) {
    (adapter as MemoryAdapter).loadTable("contract", CONTRACT_TABLE, {
      fields: [
        { name: "id", type: "integer", nullable: false, isPrimaryKey: true },
        { name: "name", type: "text", nullable: false, isPrimaryKey: false },
        { name: "score", type: "double", nullable: true, isPrimaryKey: false },
      ],
      keyFields: ["id"],
      rows: CONTRACT_ROWS.map((row) => ({ ...row })),
    });
  },
  queries: {
    selectAll: `SELECT * FROM contract.${CONTRACT_TABLE}`,
    invalid: "SELEKT nonsense",
    slow: "SLEEP 10000",
  },
}));
