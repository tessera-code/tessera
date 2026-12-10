import mysqlAdapter from "@tessera/adapter-mysql";
import { defineAdapterContract } from "./contract.js";
import { CONTRACT_ROWS, CONTRACT_TABLE, IMPORT_TABLE } from "./dataset.js";
import { mysqlAvailable, startMysql, type MysqlFlavor } from "./servers/mysql.js";

/** The shared contract, against MySQL or MariaDB (same adapter). */
export async function defineMysqlContract(flavor: MysqlFlavor): Promise<void> {
  const available = await mysqlAvailable(flavor);
  defineAdapterContract(
    flavor,
    async () => {
      const server = await startMysql(flavor);
      const table = `\`${server.database}\`.${CONTRACT_TABLE}`;
      const values = CONTRACT_ROWS.map((r) => `(${r.id}, '${r.name}', ${r.score ?? "NULL"})`).join(",\n");
      return {
        factory: mysqlAdapter,
        config: server.config(),
        secret: server.password,
        wrongSecret: `${server.password}-wrong`,
        unreachableConfig: server.config({ port: 1 }),
        target: { path: [server.database, CONTRACT_TABLE], kind: "table" },
        async reset(adapter) {
          await adapter.runQuery(
            `DROP TABLE IF EXISTS ${table};
             CREATE TABLE ${table} (id INT PRIMARY KEY, name TEXT NOT NULL, score DOUBLE);
             INSERT INTO ${table} (id, name, score) VALUES ${values};`,
          );
        },
        dropImportTable: `DROP TABLE IF EXISTS \`${server.database}\`.${IMPORT_TABLE}`,
        queries: {
          selectAll: `SELECT * FROM ${table}`,
          invalid: "SELEKT 1",
          slow: "SELECT SLEEP(10)",
          destructive: `DELETE FROM ${table}`,
        },
        teardown: () => server.stop(),
      };
    },
    { skip: !available },
  );
}
