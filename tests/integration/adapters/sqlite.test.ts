import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sqliteAdapter from "@tessera/adapter-sqlite";
import { defineAdapterContract } from "../src/contract.js";
import { CONTRACT_ROWS, CONTRACT_TABLE, IMPORT_TABLE } from "../src/dataset.js";

// SQLite needs no server: the contract runs against a file in a temporary folder.
defineAdapterContract("sqlite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tessera-sqlite-"));
  const path = join(dir, "contract.db");
  writeFileSync(path, ""); // an empty file is an empty database
  const values = CONTRACT_ROWS.map((r) => `(${r.id}, '${r.name}', ${r.score ?? "NULL"})`).join(",\n");
  return {
    factory: sqliteAdapter,
    config: { id: "00000000-0000-4000-8000-000000000004", name: "Contract (sqlite)", engine: "sqlite", options: { path }, readOnly: false },
    target: { path: [CONTRACT_TABLE], kind: "table" },
    async reset(adapter) {
      await adapter.runQuery(
        `DROP TABLE IF EXISTS ${CONTRACT_TABLE};
         CREATE TABLE ${CONTRACT_TABLE} (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score REAL);
         INSERT INTO ${CONTRACT_TABLE} (id, name, score) VALUES ${values};`,
      );
    },
    dropImportTable: `DROP TABLE IF EXISTS ${IMPORT_TABLE}`,
    queries: {
      selectAll: `SELECT * FROM ${CONTRACT_TABLE}`,
      invalid: "SELEKT 1",
      // Counts forever; only cancelling ends it.
      slow: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT max(x) FROM c",
      destructive: `DELETE FROM ${CONTRACT_TABLE}`,
    },
    teardown: async () => rmSync(dir, { recursive: true, force: true }),
  };
});
