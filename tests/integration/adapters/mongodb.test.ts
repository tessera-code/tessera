import mongoAdapter from "@tessera/adapter-mongodb";
import { defineAdapterContract } from "../src/contract.js";
import { CONTRACT_ROWS, CONTRACT_TABLE, IMPORT_TABLE } from "../src/dataset.js";
import { mongoAvailable, startMongo } from "../src/servers/mongodb.js";

const available = await mongoAvailable();

// Documents keyed by _id (the contract's id), so the contract runs on MongoDB's own key.
defineAdapterContract(
  "mongodb",
  async () => {
    const server = await startMongo();
    const coll = `db.getSiblingDB("${server.database}").${CONTRACT_TABLE}`;
    const docs = CONTRACT_ROWS.map((r) => `{ _id: ${r.id}, name: "${r.name}", score: ${r.score ?? "null"} }`).join(",\n");
    // Every document joined with every other, three times over: hundreds of millions of rows, so it only ends when cancelled.
    const join = (as: string) => `{ $lookup: { from: "${CONTRACT_TABLE}", pipeline: [], as: "${as}" } }, { $unwind: "$` + as + `" }`;
    return {
      factory: mongoAdapter,
      config: server.config(),
      secret: server.password,
      wrongSecret: `${server.password}-wrong`,
      unreachableConfig: server.config({ port: 1 }),
      target: { path: [server.database, CONTRACT_TABLE], kind: "collection" },
      key: "_id",
      async reset(adapter) {
        await adapter.runQuery(`${coll}.drop()\n${coll}.insertMany([${docs}])`);
      },
      dropImportTable: `db.${IMPORT_TABLE}.drop()`,
      queries: {
        selectAll: `db.${CONTRACT_TABLE}.find()`,
        invalid: `db.${CONTRACT_TABLE}.find({`,
        slow: `db.${CONTRACT_TABLE}.aggregate([${join("a")}, ${join("b")}, ${join("c")}, { $count: "n" }])`,
        destructive: `db.${CONTRACT_TABLE}.deleteMany({})`,
      },
      teardown: () => server.stop(),
    };
  },
  { skip: !available },
);
