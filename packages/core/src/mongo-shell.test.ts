import { describe, expect, it } from "vitest";
import { analyzeMongoShell, mongoStatementAt, parseMongoShell, parseMongoValue, ShellCall, ShellRegex, splitMongoShell } from "./mongo-shell.js";

describe("splitMongoShell", () => {
  it("ends statements at semicolons and line breaks, but not inside brackets or before a chained call", () => {
    const text = `db.a.find({
  x: 1, // a comment; with a semicolon
  s: "a;b\\"c"
})
  .sort({ x: -1 })
db.b.count(); show dbs
use shop`;
    expect(splitMongoShell(text).map((s) => s.text)).toEqual([
      `db.a.find({\n  x: 1, // a comment; with a semicolon\n  s: "a;b\\"c"\n})\n  .sort({ x: -1 })`,
      "db.b.count()",
      "show dbs",
      "use shop",
    ]);
  });

  it("reads regex literals, including slashes and semicolons inside them", () => {
    expect(splitMongoShell("db.a.find({ p: /a;b\\/c[/]/i })\ndb.a.find()").map((s) => s.text)).toEqual(["db.a.find({ p: /a;b\\/c[/]/i })", "db.a.find()"]);
  });

  it("finds the statement at the cursor", () => {
    const text = "db.a.find()\n\ndb.b.find()";
    expect(mongoStatementAt(text, 3)?.text).toBe("db.a.find()");
    expect(mongoStatementAt(text, text.length)?.text).toBe("db.b.find()");
    expect(mongoStatementAt("", 0)).toBeUndefined();
  });
});

describe("parseMongoShell", () => {
  it("reads collection methods with shell values and chained cursor methods", () => {
    const [st] = parseMongoShell(`db.orders.find({ _id: ObjectId("65f1c0ffee00000000000001"), 'total': { $gte: -2.5e1 }, tags: [1, "x",], at: new Date("2026-01-01"), name: /^a/i, gone: undefined }, { total: 1 }).sort({ at: -1 }).limit(5)`);
    expect(st).toMatchObject({ kind: "collection", collection: "orders", method: "find", chain: [{ method: "sort", args: [{ at: -1 }] }, { method: "limit", args: [5] }] });
    const [filter, projection] = (st as { args: unknown[] }).args;
    expect(filter).toEqual({
      _id: new ShellCall("ObjectId", ["65f1c0ffee00000000000001"]),
      total: { $gte: -25 },
      tags: [1, "x"],
      at: new ShellCall("Date", ["2026-01-01"]),
      name: new ShellRegex("^a", "i"),
      gone: null,
    });
    expect(projection).toEqual({ total: 1 });
  });

  it("knows collection names with dots, db[...] and getCollection, getSiblingDB, show and use", () => {
    expect(parseMongoShell("db.system.profile.find()")[0]).toMatchObject({ collection: "system.profile", method: "find" });
    expect(parseMongoShell('db["my orders"].countDocuments({})')[0]).toMatchObject({ collection: "my orders", method: "countDocuments" });
    expect(parseMongoShell('db.getSiblingDB("shop").getCollection("a.b").drop()')[0]).toMatchObject({ database: "shop", collection: "a.b", method: "drop" });
    expect(parseMongoShell("db.runCommand({ ping: 1 })")[0]).toMatchObject({ kind: "db", method: "runCommand", args: [{ ping: 1 }] });
    expect(parseMongoShell("show collections; use shop")).toMatchObject([{ kind: "show", what: "collections" }, { kind: "use", database: "shop" }]);
  });

  it("never runs JavaScript, and says where it stopped", () => {
    expect(() => parseMongoShell("db.a.find({ $where: function () { return true } })")).toThrow(/isn't a value/);
    expect(() => parseMongoShell("db.a.find({ x: 1 + 2 })")).toThrow(/Expected/);
    expect(() => parseMongoShell("db.a.find({")).toThrow(/at character \d+/);
    expect(() => parseMongoShell("require('fs')")).toThrow(/Unknown command/);
    expect(() => parseMongoShell("db.a.find(`x`)")).toThrow(/Template/);
  });

  it("keeps __proto__ keys as plain data", () => {
    const value = parseMongoValue('{ "__proto__": { "polluted": true } }') as Record<string, unknown>;
    expect(Object.keys(value)).toEqual(["__proto__"]);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("analyzeMongoShell", () => {
  const analyze = (text: string) => analyzeMongoShell(text).map((s) => [s.command, s.kind, s.destructive ?? null]);

  it("tells reads from writes", () => {
    expect(
      analyze(`db.a.find().sort({ x: 1 })
db.a.aggregate([{ $match: {} }])
db.a.aggregate([{ $match: {} }, { $out: "b" }])
db.a.insertOne({ x: 1 })
db.runCommand({ ping: 1 })
db.runCommand({ shutdown: 1 })
show dbs
use shop
db.a.find({`),
    ).toEqual([
      ["find", "read", null],
      ["aggregate", "read", null],
      ["aggregate", "write", null],
      ["insertOne", "write", null],
      ["ping", "read", null],
      ["shutdown", "write", null],
      ["show", "read", null],
      ["use", "control", null],
      ["?", "write", null],
    ]);
  });

  it("flags statements that remove or change everything", () => {
    expect(analyze("db.a.deleteMany({})")[0]?.[2]).toMatch(/every document of a/);
    expect(analyze("db.a.updateMany({}, { $set: { x: 1 } })")[0]?.[2]).toMatch(/changes every document/);
    expect(analyze("db.a.drop()")[0]?.[2]).toMatch(/deletes the collection a/);
    expect(analyze("db.dropDatabase()")[0]?.[2]).toMatch(/every collection/);
    expect(analyze('db.runCommand({ drop: "a" })')[0]?.[2]).toMatch(/collection a/);
    expect(analyze("db.a.deleteMany({ x: 1 })")[0]?.[2]).toBeNull();
  });
});
