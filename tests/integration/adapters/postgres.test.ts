import postgres from "@tessera/adapter-postgres";
import { defineAdapterContract } from "../src/contract.js";
import { CONTRACT_ROWS, CONTRACT_TABLE, IMPORT_TABLE } from "../src/dataset.js";
import { postgresAvailable, startPostgres } from "../src/servers/postgres.js";

const available = await postgresAvailable();

defineAdapterContract(
  "postgres",
  async () => {
    const server = await startPostgres();
    const values = CONTRACT_ROWS.map((r) => `(${r.id}, '${r.name}', ${r.score ?? "NULL"})`).join(",\n");
    return {
      factory: postgres,
      config: server.config(),
      secret: server.password,
      wrongSecret: `${server.password}-wrong`,
      unreachableConfig: server.config({ port: 1 }),
      target: { path: [server.database, "public", CONTRACT_TABLE], kind: "table" },
      async reset(adapter) {
        await adapter.runQuery(
          `DROP TABLE IF EXISTS public.${CONTRACT_TABLE};
           CREATE TABLE public.${CONTRACT_TABLE} (id integer PRIMARY KEY, name text NOT NULL, score double precision);
           INSERT INTO public.${CONTRACT_TABLE} (id, name, score) VALUES ${values};`,
        );
      },
      dropImportTable: `DROP TABLE IF EXISTS public.${IMPORT_TABLE}`,
      queries: {
        selectAll: `SELECT * FROM public.${CONTRACT_TABLE}`,
        invalid: "SELEKT 1",
        slow: "SELECT pg_sleep(10)",
        destructive: `DELETE FROM public.${CONTRACT_TABLE}`,
      },
      teardown: () => server.stop(),
    };
  },
  { skip: !available },
);
