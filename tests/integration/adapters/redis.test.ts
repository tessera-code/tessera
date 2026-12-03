import redisAdapter from "@tessera/adapter-redis";
import { defineAdapterContract } from "../src/contract.js";
import { CONTRACT_ROWS, CONTRACT_TABLE, NEW_ROW } from "../src/dataset.js";
import { redisAvailable, startRedis } from "../src/servers/redis.js";

const available = await redisAvailable();

/** The contract's rows are hashes "tessera_contract:<id>", one per row; the grid's key column holds the id. */
const INDEX = `${CONTRACT_TABLE}_idx`;
/** Every key a test may create, so resetting deletes only the contract's own keys. */
const KEYS = [...CONTRACT_ROWS.map((r) => r.id), NEW_ROW.id, 2000, 9999, 99_999].map((id) => `${CONTRACT_TABLE}:${id}`);

defineAdapterContract(
  "redis",
  async () => {
    const server = await startRedis();
    const config = server.config();
    // The search index the contract's "select all" query uses, made once (it follows the keys as they change).
    const setup = redisAdapter.create();
    await setup.connect(config, server.password);
    try {
      await setup.runQuery(`FT.CREATE ${INDEX} ON HASH PREFIX 1 ${CONTRACT_TABLE}: SCHEMA name TEXT SORTABLE score NUMERIC`);
    } catch (err) {
      if (!/already exists/i.test(String((err as Error).message))) throw err;
    } finally {
      await setup.disconnect();
    }
    return {
      factory: redisAdapter,
      config,
      secret: server.password,
      wrongSecret: `${server.password}-wrong`,
      unreachableConfig: server.config({ port: 1 }),
      target: { path: ["db0", `${CONTRACT_TABLE}:*`], kind: "keyPattern" },
      key: "key",
      async reset(adapter) {
        await adapter.runQuery(`DEL ${KEYS.join(" ")}`);
        await adapter.runQuery(
          CONTRACT_ROWS.map((r) => `HSET ${CONTRACT_TABLE}:${r.id} name ${r.name}${r.score === null ? "" : ` score ${r.score}`}`).join("\n"),
        );
      },
      queries: {
        selectAll: `FT.SEARCH ${INDEX} * LIMIT 0 1000`,
        invalid: "NOSUCHCOMMAND tessera",
        // Blocks for 10 seconds on a list that never gets an item.
        slow: `BLPOP ${CONTRACT_TABLE}:never 10`,
        destructive: "FLUSHDB",
      },
      teardown: () => server.stop(),
    };
  },
  { skip: !available },
);
