import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import redisAdapter, { RedisAdapter } from "@tessera/adapter-redis";
import type { KeyData, ObjectRef } from "@tessera/core";
import { redisAvailable, startRedis, type RedisServer } from "../src/servers/redis.js";

const available = await redisAvailable();

/** Behaviour beyond the shared contract. Keys live in database 1, under "tessera_specific:". */
describe.skipIf(!available)("redis adapter specifics", () => {
  let server: RedisServer;
  let adapter: RedisAdapter;
  const P = "tessera_specific:";
  const group: ObjectRef = { path: ["db1", `${P}*`], kind: "keyPattern" };
  const run = (text: string) => adapter.runQuery(`SELECT 1\n${text}`);
  const value = async (text: string) => (await run(text)).results.at(-1)!.records;

  beforeAll(async () => {
    server = await startRedis();
  });
  afterAll(() => server?.stop());
  beforeEach(async () => {
    adapter = redisAdapter.create() as RedisAdapter;
    await adapter.connect(server.config(), server.password);
    // Only this file's keys: the server may be shared.
    const keys = (await value(`SCAN 0 MATCH ${P}* COUNT 100000`)).map((r) => r["key"] as string);
    if (keys.length) await run(`DEL ${keys.join(" ")}`);
  });
  afterEach(() => adapter.disconnect());

  it("lists databases with keys, and groups keys by their first segment", async () => {
    await run(`SET ${P}a 1\nSET ${P}b 2`);
    expect((await adapter.listNamespaces()).map((n) => n.path[0])).toEqual(expect.arrayContaining(["db0", "db1"]));
    const groups = await adapter.listNamespaces({ path: ["db1"], kind: "database" });
    expect(groups[0]).toEqual({ path: ["db1", "*"], kind: "keyPattern", hasChildren: false });
    expect(groups.map((g) => g.path[1])).toContain(`${P}*`);
  });

  it("shows every type in the grid, with TTLs, and hash fields as columns", async () => {
    await run(
      [
        `HSET ${P}h name ann type admin`,
        `SET ${P}s 007 EX 100`,
        `RPUSH ${P}l a b`,
        `SADD ${P}set x`,
        `ZADD ${P}z 1.5 m`,
        `XADD ${P}x 1-0 f v`,
      ].join("\n"),
    );
    const page = await adapter.read(group, { limit: 50, sort: [{ field: "key", direction: "asc" }] });
    const byKey = Object.fromEntries(page.records.map((r) => [r["key"], r]));
    expect(byKey["h"]).toMatchObject({ type: "hash", ttl: null, name: "ann", "@type": "admin", value: null });
    expect(byKey["s"]).toMatchObject({ type: "string", value: "007" });
    expect(byKey["s"]!["ttl"]).toBeGreaterThan(90);
    expect(byKey["l"]).toMatchObject({ type: "list", value: ["a", "b"] });
    expect(byKey["set"]).toMatchObject({ type: "set", value: ["x"] });
    expect(byKey["z"]).toMatchObject({ type: "zset", value: { m: 1.5 } });
    expect(byKey["x"]).toMatchObject({ type: "stream", value: [{ id: "1-0", fields: { f: "v" } }] });
    expect(page.fields.map((f) => f.name)).toEqual(expect.arrayContaining(["key", "type", "ttl", "value", "name", "@type"]));
  });

  it("edits from the grid: TTLs, renames and string values", async () => {
    await run(`SET ${P}s hello\nHSET ${P}h a 1`);
    await adapter.applyChanges(group, {
      updates: [
        { key: { key: "s" }, changes: { key: "renamed", value: "world", ttl: 300 } },
        { key: { key: "h" }, changes: { "@type": "x" } },
      ],
    });
    expect(await value(`GET ${P}renamed`)).toEqual([{ value: "world" }]);
    expect(Number((await value(`TTL ${P}renamed`))[0]!["value"])).toBeGreaterThan(290);
    expect(await value(`HGET ${P}h type`)).toEqual([{ value: "x" }]);
    await expect(adapter.update(group, { key: "h" }, { value: "x" })).rejects.toMatchObject({ code: "invalid-input" });
  });

  it("round-trips every type through the key editor", async () => {
    const values: KeyData[] = [
      { type: "string", value: "line 1\nline 2" },
      { type: "hash", value: { a: "1", b: "two" } },
      { type: "list", value: ["b", "a", "b"] },
      { type: "set", value: ["a", "b"] },
      { type: "zset", value: { low: -1.5, top: "inf" } },
    ];
    for (const [i, data] of values.entries()) {
      await adapter.putKey(group, undefined, { name: `${P}k${i}`, data });
      expect((await adapter.getKey(group, { key: `k${i}` })).data).toEqual(data);
    }
    // Change the hash: one field changed, one removed, one added.
    await adapter.putKey(group, { key: "k1" }, { name: `${P}k1`, data: { type: "hash", value: { a: "1!", c: "3" } } });
    expect((await adapter.getKey(group, { key: "k1" })).data).toEqual({ type: "hash", value: { a: "1!", c: "3" } });
    // Change a list's type to a set, keeping its expiry; then rename it.
    await run(`EXPIRE ${P}k2 500`);
    await adapter.putKey(group, { key: "k2" }, { name: `${P}k2`, data: { type: "set", value: ["only"] } });
    await adapter.putKey(group, { key: "k2" }, { name: `${P}k2b`, data: { type: "set", value: ["only", "more"] } });
    const moved = await adapter.getKey(group, { key: "k2b" });
    expect(moved.data).toEqual({ type: "set", value: ["more", "only"] });
    expect(moved.ttl).toBeGreaterThan(490);
    await expect(adapter.getKey(group, { key: "k2" })).rejects.toMatchObject({ code: "not-found" });
  });

  it("adds and removes stream entries, but won't change one", async () => {
    await adapter.putKey(group, undefined, { name: `${P}x`, data: { type: "stream", value: [{ id: "1-1", fields: { n: "1" } }, { id: "2-1", fields: { n: "2" } }] } });
    await adapter.putKey(group, { key: "x" }, { name: `${P}x`, data: { type: "stream", value: [{ id: "2-1", fields: { n: "2" } }, { id: "*", fields: { n: "3" } }] } });
    const entries = (await adapter.getKey(group, { key: "x" })).data!.value as { id: string; fields: Record<string, string> }[];
    expect(entries.map((e) => e.fields["n"])).toEqual(["2", "3"]);
    await expect(
      adapter.putKey(group, { key: "x" }, { name: `${P}x`, data: { type: "stream", value: [{ id: "2-1", fields: { n: "changed" } }] } }),
    ).rejects.toMatchObject({ code: "invalid-input" });
  });

  it("opens large and binary keys read-only", async () => {
    await run(`SET ${P}bin "\\xff\\xfe"`);
    const bin = await adapter.getKey(group, { key: "bin" });
    expect(bin.readOnly).toMatch(/isn't text/);
    await expect(adapter.putKey(group, { key: "bin" }, { name: `${P}bin`, data: { type: "string", value: "x" } })).rejects.toMatchObject({ code: "invalid-input" });
    const [row] = (await adapter.read(group, { limit: 5, filters: [{ field: "key", op: "eq", value: "bin" }] })).records;
    expect(row?.["value"]).toBe("\\xfffe");
  });

  it("runs commands in the query editor, shaped as tables, keeping the session", async () => {
    await run(`HSET ${P}h a 1 b 2`);
    const hash = await value(`HGETALL ${P}h`);
    expect(hash).toEqual([
      { field: "a", value: 1 },
      { field: "b", value: 2 },
    ]);
    // MULTI and SELECT carry from one run to the next on the editor's own connection.
    await adapter.runQuery(`SELECT 1\nMULTI\nINCR ${P}n\nINCR ${P}n`);
    const exec = await adapter.runQuery("EXEC");
    expect(exec.results[0]!.records).toEqual([{ value: 1 }, { value: 2 }]);
    await expect(adapter.runQuery("AUTH x")).rejects.toMatchObject({ code: "unsupported" });
  });

  it("refuses writes on a read-only connection, but runs reads", async () => {
    await run(`SET ${P}s v`);
    const ro = redisAdapter.create();
    await ro.connect(server.config({ readOnly: true, options: { database: 1 } }), server.password);
    try {
      await expect(ro.runQuery(`GET ${P}s`)).resolves.toMatchObject({ results: [{ records: [{ value: "v" }] }] });
      await expect(ro.runQuery(`SET ${P}s w`)).rejects.toMatchObject({ code: "read-only" });
      await expect(ro.delete(group, [{ key: "s" }])).rejects.toMatchObject({ code: "read-only" });
    } finally {
      await ro.disconnect();
    }
  });
});
