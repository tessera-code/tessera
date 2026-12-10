import oracleAdapter from "@tessera/adapter-oracle";
import { defineAdapterContract } from "../src/contract.js";
import { CONTRACT_ROWS, CONTRACT_TABLE, IMPORT_TABLE } from "../src/dataset.js";
import { oracleAvailable, startOracle } from "../src/servers/oracle.js";

const available = await oracleAvailable();

defineAdapterContract(
  "oracle",
  async () => {
    const server = await startOracle();
    // Quoted, so the names stay lower case as the contract expects.
    const table = `"${CONTRACT_TABLE}"`;
    const rows = CONTRACT_ROWS.map((r) => `SELECT ${r.id}, '${r.name}', ${r.score ?? "NULL"} FROM dual`).join(" UNION ALL\n");
    return {
      factory: oracleAdapter,
      config: server.config(),
      secret: server.password,
      wrongSecret: `${server.password}-wrong`,
      unreachableConfig: server.config({ port: 1 }),
      target: { path: [server.schema, CONTRACT_TABLE], kind: "table" },
      async reset(adapter) {
        await adapter.runQuery(
          `BEGIN EXECUTE IMMEDIATE 'DROP TABLE ${table} PURGE'; EXCEPTION WHEN OTHERS THEN IF SQLCODE <> -942 THEN RAISE; END IF; END;
           CREATE TABLE ${table} ("id" NUMBER(10) PRIMARY KEY, "name" VARCHAR2(100) NOT NULL, "score" BINARY_DOUBLE);
           INSERT INTO ${table} ("id", "name", "score") ${rows};`,
        );
      },
      dropImportTable: `BEGIN EXECUTE IMMEDIATE 'DROP TABLE "${IMPORT_TABLE}" PURGE'; EXCEPTION WHEN OTHERS THEN IF SQLCODE <> -942 THEN RAISE; END IF; END;`,
      queries: {
        selectAll: `SELECT * FROM ${table}`,
        invalid: "SELEKT 1 FROM dual",
        slow: "BEGIN DBMS_SESSION.SLEEP(10); END;",
        destructive: `DELETE FROM ${table}`,
      },
      teardown: () => server.stop(),
    };
  },
  { skip: !available },
);
