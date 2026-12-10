import mssqlAdapter from "@tessera/adapter-mssql";
import { defineAdapterContract } from "../src/contract.js";
import { CONTRACT_ROWS, CONTRACT_TABLE, IMPORT_TABLE } from "../src/dataset.js";
import { mssqlAvailable, startMssql } from "../src/servers/mssql.js";

const available = await mssqlAvailable();

defineAdapterContract(
  "mssql",
  async () => {
    const server = await startMssql();
    const table = `dbo.${CONTRACT_TABLE}`;
    // One INSERT takes at most 1000 rows; the contract has 120.
    const values = CONTRACT_ROWS.map((r) => `(${r.id}, N'${r.name}', ${r.score ?? "NULL"})`).join(",\n");
    return {
      factory: mssqlAdapter,
      config: server.config(),
      secret: server.password,
      wrongSecret: `${server.password}-wrong`,
      unreachableConfig: server.config({ port: 1 }),
      target: { path: [server.database, "dbo", CONTRACT_TABLE], kind: "table" },
      async reset(adapter) {
        await adapter.runQuery(
          `DROP TABLE IF EXISTS ${table};
           CREATE TABLE ${table} (id INT PRIMARY KEY, name NVARCHAR(100) NOT NULL, score FLOAT NULL);
           INSERT INTO ${table} (id, name, score) VALUES ${values};`,
        );
      },
      dropImportTable: `DROP TABLE IF EXISTS dbo.${IMPORT_TABLE}`,
      queries: {
        selectAll: `SELECT * FROM ${table}`,
        invalid: "SELEKT 1 FROM",
        slow: "WAITFOR DELAY '00:00:10'",
        destructive: `DELETE FROM ${table}`,
      },
      teardown: () => server.stop(),
    };
  },
  { skip: !available },
);
