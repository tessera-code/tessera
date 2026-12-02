import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoAdapter, { MAX_QUERY_ROWS, MongoAdapter } from "@tessera/adapter-mongodb";
import type { ObjectRef } from "@tessera/core";
import { mongoAvailable, startMongo, type MongoServer } from "../src/servers/mongodb.js";

const available = await mongoAvailable();

/** Behaviour beyond the shared contract. */
describe.skipIf(!available)("mongodb adapter specifics", () => {
  let server: MongoServer;
  let adapter: MongoAdapter;
  const db = "tessera_specific";
  const coll = (name: string): ObjectRef => ({ path: [db, name], kind: "collection" });
  const run = (text: string) => adapter.runQuery(`use ${db}\n${text}`);

  beforeAll(async () => {
    server = await startMongo();
  });
  afterAll(() => server?.stop());
  beforeEach(async () => {
    adapter = mongoAdapter.create() as MongoAdapter;
    await adapter.connect(server.config(), server.password);
    await run("db.dropDatabase()");
  });
  afterEach(() => adapter.disconnect());

  it("returns BSON values exactly, as JSON-compatible data, and edits them back to the same types", async () => {
    await run(`db.types.insertOne({
      _id: ObjectId("65f1c0ffee00000000000001"), at: ISODate("2026-12-01T10:15:30.123Z"), n: NumberInt(5), d: 2.5,
      big: NumberLong("9007199254740993"), money: NumberDecimal("12.30"), uid: UUID("12345678-1234-4234-8234-123456789abc"),
      nested: { ref: ObjectId("65f1c0ffee00000000000002"), when: ISODate("2026-01-01T00:00:00Z") }, tags: ["a", 1] })`);
    const page = await adapter.read(coll("types"), { limit: 5 });
    const [doc] = page.records;
    expect(doc).toEqual({
      _id: "65f1c0ffee00000000000001",
      at: "2026-12-01T10:15:30.123Z",
      n: 5,
      d: 2.5,
      big: "9007199254740993",
      money: "12.30",
      uid: "12345678-1234-4234-8234-123456789abc",
      nested: { ref: { $oid: "65f1c0ffee00000000000002" }, when: { $date: "2026-01-01T00:00:00.000Z" } },
      tags: ["a", 1],
    });
    expect(JSON.parse(JSON.stringify(page.records))).toEqual(page.records);
    expect(Object.fromEntries(page.fields.map((f) => [f.name, f.type]))).toMatchObject({
      _id: "objectId",
      at: "date",
      n: "int",
      d: "double",
      big: "long",
      money: "decimal",
      uid: "uuid",
      nested: "object",
      tags: "array",
    });

    // Edit with the grid's text values; types stay as they were.
    expect(
      await adapter.update(coll("types"), { _id: "65f1c0ffee00000000000001" }, {
        at: "2027-01-02T03:04:05.000Z",
        d: 3,
        money: "99.95",
        nested: { ref: { $oid: "65f1c0ffee00000000000003" } },
      }),
    ).toEqual({ affected: 1 });
    const { results } = await run(
      `db.types.aggregate([{ $project: { at: { $type: "$at" }, d: { $type: "$d" }, money: { $type: "$money" }, ref: { $type: "$nested.ref" }, _id: 0 } }])`,
    );
    expect(results[1]?.records).toEqual([{ at: "date", d: "double", money: "decimal", ref: "objectId" }]);
  });

  it("finds documents by ObjectId text, filters on any type, and inserts with generated ids", async () => {
    await run(`db.f.insertMany([{ _id: ObjectId("65f1c0ffee00000000000001"), total: 15, label: "x" }, { _id: ObjectId("65f1c0ffee00000000000002"), total: 150 }])`);
    const byId = await adapter.read(coll("f"), { limit: 5, filters: [{ field: "_id", op: "eq", value: "65f1c0ffee00000000000002" }] });
    expect(byId.records.map((r) => r["total"])).toEqual([150]);
    const contains = await adapter.read(coll("f"), { limit: 5, filters: [{ field: "total", op: "contains", value: "15" }], sort: [{ field: "total", direction: "desc" }] });
    expect(contains.records.map((r) => r["total"])).toEqual([150, 15]);
    expect(await adapter.insert(coll("f"), [{ total: 7 }])).toEqual({ affected: 1 });
    const added = await adapter.read(coll("f"), { limit: 5, filters: [{ field: "total", op: "eq", value: 7 }] });
    expect(added.records[0]?.["_id"]).toMatch(/^[0-9a-f]{24}$/);
    await expect(adapter.read(coll("f"), { limit: 5, filters: [{ field: "$where", op: "eq", value: "sleep(100)" }] })).rejects.toMatchObject({ code: "invalid-input" });
    await expect(adapter.read(coll("f"), { limit: 5, filters: [{ field: "label", op: "eq", value: { $ne: null } }] })).rejects.toMatchObject({ code: "invalid-input" });
  });

  it("lists databases and collections, views apart, and describes shapes and indexes", async () => {
    await run(`db.people.insertMany([{ name: "a", email: "a@x", age: 30 }, { name: "b" }])
db.people.createIndex({ email: 1 }, { unique: true, name: "email_unique" })
db.createCollection("adults", { viewOn: "people", pipeline: [{ $match: { age: { $gte: 18 } } }] })`);
    expect((await adapter.listNamespaces()).map((n) => n.path[0])).toContain(db);
    expect((await adapter.listNamespaces({ path: [db], kind: "database" })).map((n) => [n.path[1], n.kind])).toEqual([
      ["adults", "view"],
      ["people", "collection"],
    ]);
    const info = await adapter.describe(coll("people"));
    expect(info.keyFields).toEqual(["_id"]);
    expect(info.fields.map((f) => [f.name, f.type, f.nullable])).toEqual([
      ["_id", "objectId", false],
      ["name", "string", false],
      ["email", "string", true],
      ["age", "int", true],
    ]);
    expect(info.approximateCount).toBe(2);
    expect(info.indexes).toEqual([
      { name: "_id_", fields: ["_id"], unique: true, primary: true },
      { name: "email_unique", fields: ["email"], unique: true, primary: false },
    ]);
    expect((await adapter.read({ path: [db, "adults"], kind: "view" }, { limit: 5 })).records.map((r) => r["name"])).toEqual(["a"]);
  });

  it("runs shell commands: several per run, use, counts, cursors and commands", async () => {
    const { results } = await run(`db.s.insertMany([{ k: 1 }, { k: 2 }, { k: 2 }])
db.s.find({ k: { $gte: 2 } }, { _id: 0 }).sort({ k: -1 }).limit(1)
db.s.updateMany({ k: 2 }, { $set: { seen: true } })
db.s.countDocuments({ seen: true }); db.s.distinct("k")
db.runCommand({ ping: 1 })
show collections`);
    expect(results.slice(1).map((r) => r.affected ?? r.records)).toEqual([
      3,
      [{ k: 2 }],
      2,
      [{ count: 2 }],
      [{ k: 1 }, { k: 2 }],
      [{ ok: 1 }],
      [{ name: "s", type: "collection" }],
    ]);
    // `use` lasts across runs, as in the shell.
    expect((await adapter.runQuery("db.s.estimatedDocumentCount()")).results[0]?.records).toEqual([{ count: 3 }]);

    const big = await run(`db.many.insertMany([${Array.from({ length: 50 }, (_, i) => `{ i: ${i} }`).join(", ")}])
db.many.aggregate([{ $unionWith: "many" }, { $unionWith: "many" }])`);
    expect(big.results[2]?.records).toHaveLength(150);
    expect(MAX_QUERY_ROWS).toBeGreaterThan(150);
    await expect(run("db.s.find({ $where: function () { return true } })")).rejects.toMatchObject({ code: "query-failed", message: /isn't a value/ });
  });

  it("keeps read-only connections read-only, in the editor too", async () => {
    await run("db.ro.insertOne({ x: 1 })");
    const ro = mongoAdapter.create();
    await ro.connect(server.config({ readOnly: true }), server.password);
    try {
      await expect(ro.runQuery(`use ${db}\ndb.ro.insertOne({ x: 2 })`)).rejects.toMatchObject({ code: "read-only" });
      await expect(ro.runQuery(`use ${db}\ndb.runCommand({ drop: "ro" })`)).rejects.toMatchObject({ code: "read-only" });
      await expect(ro.insert(coll("ro"), [{ x: 3 }])).rejects.toMatchObject({ code: "read-only" });
      expect((await ro.runQuery(`use ${db}\ndb.ro.countDocuments()`)).results[1]?.records).toEqual([{ count: 1 }]);
    } finally {
      await ro.disconnect();
    }
  });

  it("previews staged edits as shell commands", async () => {
    await run(`db.p.insertOne({ _id: ObjectId("65f1c0ffee00000000000001"), name: "a", at: ISODate("2026-01-01T00:00:00Z") })`);
    const preview = await adapter.previewChanges(coll("p"), {
      deletes: [{ _id: "65f1c0ffee00000000000001" }],
      updates: [{ key: { _id: "65f1c0ffee00000000000001" }, changes: { name: "it's", at: "2026-02-01T00:00:00Z" } }],
      inserts: [{ name: "new" }],
    });
    const c = `db.getSiblingDB("${db}").getCollection("p")`;
    expect(preview).toEqual([
      `${c}.deleteOne({ _id: ObjectId("65f1c0ffee00000000000001") })`,
      `${c}.updateOne({ _id: ObjectId("65f1c0ffee00000000000001") }, { $set: { name: "it's", at: ISODate("2026-02-01T00:00:00.000Z") } })`,
      `${c}.insertOne({ name: "new" })`,
    ]);
  });
});
