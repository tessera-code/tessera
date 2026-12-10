import cassandraAdapter from "@tessera/adapter-cassandra";
import { defineAdapterContract } from "../src/contract.js";
import { CONTRACT_ROWS, CONTRACT_TABLE, NEW_ROW } from "../src/dataset.js";
import { cassandraAvailable, startCassandra } from "../src/servers/cassandra.js";

const available = await cassandraAvailable();

const KEYSPACE = "tessera";
const TABLE = `${KEYSPACE}.${CONTRACT_TABLE}`;
/** Ids a test may add, which resetting removes again. */
const EXTRA_IDS = [NEW_ROW.id, 2000, 9999, 99_999];

defineAdapterContract(
  "cassandra",
  async () => {
    const server = await startCassandra();
    const config = server.config();
    // The keyspace, table and slow function, made once: schema changes are slow in Cassandra.
    const setup = cassandraAdapter.create();
    await setup.connect(config, server.password);
    try {
      await setup.runQuery(
        [
          `CREATE KEYSPACE IF NOT EXISTS ${KEYSPACE} WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1};`,
          `CREATE TABLE IF NOT EXISTS ${TABLE} (id int PRIMARY KEY, name text, score double);`,
          // Some tens of milliseconds of arithmetic per row: seconds over the table, well under the per-call limit.
          `CREATE OR REPLACE FUNCTION ${KEYSPACE}.tessera_spin(n int) RETURNS NULL ON NULL INPUT RETURNS double LANGUAGE java
             AS $$ double x = 0; for (int i = 0; i < 20000000; i++) { x += Math.sqrt(i + n); } return x; $$;`,
        ].join("\n"),
      );
    } finally {
      await setup.disconnect();
    }
    return {
      factory: cassandraAdapter,
      config,
      secret: server.password,
      wrongSecret: `${server.password}-wrong`,
      unreachableConfig: server.config({ port: 1 }),
      target: { path: [KEYSPACE, CONTRACT_TABLE], kind: "table" },
      async reset(adapter) {
        // Writing every row again restores any a test changed; nulls are written too.
        await adapter.runQuery(
          [
            `DELETE FROM ${TABLE} WHERE id IN (${EXTRA_IDS.join(", ")});`,
            ...CONTRACT_ROWS.map((r) => `INSERT INTO ${TABLE} (id, name, score) VALUES (${r.id}, '${r.name}', ${r.score ?? "null"});`),
          ].join("\n"),
        );
      },
      queries: {
        selectAll: `SELECT * FROM ${TABLE}`,
        invalid: "SELEC nonsense FROM nowhere",
        slow: `SELECT ${KEYSPACE}.tessera_spin(id) FROM ${TABLE}`,
        destructive: `TRUNCATE ${TABLE}`,
      },
      teardown: () => server.stop(),
    };
  },
  { skip: !available },
);
