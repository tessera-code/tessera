import { describe, expect, it } from "vitest";
import type { ConnectionConfig } from "@tessera/core";
import { mapRedisError } from "./errors.js";
import { clientOptions, parseSettings } from "./options.js";
import { readKey, readRecords, type Reader } from "./read.js";
import { infoRows, plain, toResults } from "./replies.js";
import { columnToField, compareValues, containsGlob, escapeGlob, fieldToColumn, gridValue, groupOf, keyName, matches, rowKey } from "./values.js";
import { commandText, createCommands, diffCommands, insertCommands, updateCommands } from "./writes.js";
import localityFactory from "./index.js";

const config = (options: ConnectionConfig["options"], readOnly = false): ConnectionConfig => ({
  id: "00000000-0000-4000-8000-000000000001",
  name: "Test",
  engine: "redis",
  options,
  readOnly,
});

const b = (s: string) => Buffer.from(s);

describe("settings", () => {
  it("reads fields or a URL, but never a password in the URL", () => {
    expect(parseSettings(config({}))).toMatchObject({ host: "localhost", port: 6379, database: 0, sslMode: "disable" });
    expect(parseSettings(config({ url: "rediss://app@cache.example.com:6380/2" }))).toMatchObject({
      host: "cache.example.com",
      port: 6380,
      database: 2,
      user: "app",
      sslMode: "verify-full",
    });
    expect(() => parseSettings(config({ url: "redis://:secret@h:6379" }))).toThrow(/password/);
    expect(() => parseSettings(config({ url: "http://h" }))).toThrow(/redis:\/\//);
    expect(() => parseSettings(config({ database: -1 }))).toThrow(/Database/);
  });

  it("never reconnects or queues commands behind the app's back", () => {
    const options = clientOptions(parseSettings(config({ host: "10.0.0.5", sslMode: "require" })), "pw");
    expect(options).toMatchObject({ lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, password: "pw", protocol: 2 });
    expect(options.retryStrategy?.(1)).toBeNull();
    expect(options.tls).toEqual({ rejectUnauthorized: false });
    expect(clientOptions(parseSettings(config({ host: "cache.example.com", sslMode: "verify-full" })), undefined).tls).toEqual({ servername: "cache.example.com" });
  });

  it("connects to an SSH tunnel's local port, checking TLS against the server's own name", () => {
    const settings = { ...parseSettings(config({ url: "rediss://cache.example.com:6380/2" })), via: { host: "127.0.0.1", port: 40005 } };
    const options = clientOptions(settings, undefined);
    expect(options).toMatchObject({ host: "127.0.0.1", port: 40005, db: 2, tls: { servername: "cache.example.com" } });
    const cert = (name: string) => ({ subject: { CN: name }, subjectaltname: `DNS:${name}` }) as unknown as import("node:tls").PeerCertificate;
    expect((options.tls as import("node:tls").ConnectionOptions).checkServerIdentity!("127.0.0.1", cert("cache.example.com"))).toBeUndefined();
    expect((options.tls as import("node:tls").ConnectionOptions).checkServerIdentity!("127.0.0.1", cert("127.0.0.1"))).toBeInstanceOf(Error);
    expect(clientOptions({ ...settings, sslMode: "disable" }, undefined).tls).toBeUndefined();
  });
});

describe("grid values", () => {
  it("shows text that spells a number as that number, and nothing else", () => {
    expect(gridValue("42")).toBe(42);
    expect(gridValue("-1.5")).toBe(-1.5);
    for (const t of ["007", "1e3", "1.50", "-0", "9007199254740993", " 1", "abc", ""]) expect(gridValue(t)).toBe(t);
  });

  it("names rows by key without the group's prefix, and escapes hash fields named like the fixed columns", () => {
    expect(groupOf({ path: ["db3", "user:*"], kind: "keyPattern" })).toEqual({ db: 3, prefix: "user:" });
    expect(() => groupOf({ path: ["db0", "user"], kind: "keyPattern" })).toThrow(/no key group/);
    expect(rowKey("user:17", "user:")).toBe(17);
    expect(rowKey("user:ann", "user:")).toBe("ann");
    expect(keyName(17, "user:")).toBe("user:17");
    expect(() => keyName("", "user:")).toThrow(/name/);
    expect(fieldToColumn("type")).toBe("@type");
    expect(fieldToColumn("@x")).toBe("@@x");
    expect(columnToField("@@x")).toBe("@x");
    expect(fieldToColumn("name")).toBe("name");
  });

  it("matches keys literally and case-insensitively in SCAN globs", () => {
    expect(escapeGlob("a*b[1]?")).toBe("a\\*b\\[1\\]\\?");
    expect(containsGlob("Ab-1*")).toBe("*[aA][bB]-1\\**");
  });

  it("compares and filters like the other engines", () => {
    expect([10, "b", null, 2, "a"].sort(compareValues)).toEqual([null, 2, 10, "a", "b"]);
    expect(matches(7, { field: "k", op: "eq", value: "7" })).toBe(true);
    expect(matches("name-012", { field: "k", op: "contains", value: "NAME-01" })).toBe(true);
    expect(matches(undefined, { field: "k", op: "isNull" })).toBe(true);
    expect(matches(undefined, { field: "k", op: "gt", value: 1 })).toBe(false);
    expect(matches(undefined, { field: "k", op: "neq", value: 1 })).toBe(true);
  });
});

/** A fake server holding a few keys, answering the commands read.ts sends. */
function fakeReader(keys: Record<string, { type: string; ttl?: number; value: unknown }>): Reader {
  return {
    async batch(commands) {
      return commands.map(([cmd, name, ...args]) => {
        const k = keys[name!];
        switch (cmd) {
          case "TYPE":
            return b(k?.type ?? "none");
          case "TTL":
            return String(k ? (k.ttl ?? -1) : -2);
          case "STRLEN":
            return String((k!.value as string).length);
          case "HLEN":
          case "SCARD":
          case "LLEN":
          case "ZCARD":
          case "XLEN":
            return String(Array.isArray(k!.value) ? k!.value.length : Object.keys(k!.value as object).length);
          case "GET":
            return b(k!.value as string);
          case "HGETALL":
            return Object.entries(k!.value as object).flatMap(([f, v]) => [b(f), b(v as string)]);
          case "LRANGE":
            return (k!.value as string[]).map(b);
          case "SMEMBERS":
            return (k!.value as string[]).map(b);
          case "SSCAN":
            return [b("0"), (k!.value as string[]).map(b)];
          case "ZRANGE":
            return Object.entries(k!.value as object).flatMap(([m, s]) => [b(m), b(String(s))]);
          case "XRANGE":
            return (k!.value as { id: string; fields: Record<string, string> }[]).map((e) => [b(e.id), Object.entries(e.fields).flatMap(([f, v]) => [b(f), b(v)])]);
          default:
            throw new Error(`fake reader: ${cmd} ${args.join(" ")}`);
        }
      });
    },
  };
}

describe("reading keys", () => {
  const reader = fakeReader({
    "t:1": { type: "hash", value: { name: "one", score: "1.5", type: "x" } },
    "t:2": { type: "string", ttl: 30, value: "007" },
    "t:3": { type: "list", value: ["a", "b"] },
    "t:4": { type: "zset", value: { a: "1", b: "inf" } },
    "t:5": { type: "set", value: ["y", "x"] },
    "t:6": { type: "stream", value: [{ id: "1-0", fields: { f: "v" } }] },
  });

  it("makes one row per key: hashes as columns, everything else in value", async () => {
    const rows = await readRecords(reader, ["t:1", "t:2", "t:gone", "t:3", "t:4"], "t:");
    expect(rows).toEqual([
      { key: 1, type: "hash", ttl: null, name: "one", score: 1.5, "@type": "x" },
      { key: 2, type: "string", ttl: 30, value: "007" },
      undefined,
      { key: 3, type: "list", ttl: null, value: ["a", "b"] },
      { key: 4, type: "zset", ttl: null, value: { a: 1, b: "inf" } },
    ]);
  });

  it("reads a whole key for the key editor, keeping text as text", async () => {
    expect(await readKey(reader, "t:1")).toEqual({ name: "t:1", ttl: null, typeName: "hash", length: 3, data: { type: "hash", value: { name: "one", score: "1.5", type: "x" } } });
    expect((await readKey(reader, "t:5"))?.data).toEqual({ type: "set", value: ["x", "y"] });
    expect((await readKey(reader, "t:6"))?.data).toEqual({ type: "stream", value: [{ id: "1-0", fields: { f: "v" } }] });
    expect(await readKey(reader, "t:gone")).toBeUndefined();
  });
});

describe("writing", () => {
  it("adds grid rows as hashes or strings", () => {
    expect(insertCommands("t:9", { key: 9, name: "n", score: 2.5, ttl: 60 })).toEqual([
      ["HSET", "t:9", "name", "n", "score", "2.5"],
      ["EXPIRE", "t:9", "60"],
    ]);
    expect(insertCommands("t:9", { key: 9, value: 7 })).toEqual([["SET", "t:9", "7"]]);
    expect(() => insertCommands("t:9", { key: 9, type: "list" })).toThrow(/\+ Key/);
    expect(() => insertCommands("t:9", { key: 9 })).toThrow(/needs a value/);
  });

  it("applies grid edits: fields, null removes a field, ttl, rename", () => {
    expect(updateCommands("t:5", "hash", { name: "x", score: null, "@type": "y", ttl: null })).toEqual([
      ["HDEL", "t:5", "score"],
      ["HSET", "t:5", "name", "x", "type", "y"],
      ["PERSIST", "t:5"],
    ]);
    expect(updateCommands("t:5", "string", { key: 6, value: "v" }, "t:6")).toEqual([
      ["RENAME", "t:5", "t:6"],
      ["SET", "t:6", "v", "KEEPTTL"],
    ]);
    expect(() => updateCommands("t:5", "list", { value: "x" })).toThrow(/Open it/);
    expect(() => updateCommands("t:5", "string", { name: "x" })).toThrow(/no fields/);
    expect(() => updateCommands("t:5", "string", { ttl: 0 })).toThrow(/TTL/);
  });

  it("writes only what changed from the key editor", () => {
    expect(createCommands("z", { type: "zset", value: { a: 1, b: "inf" } })).toEqual([["ZADD", "z", "1", "a", "+inf", "b"]]);
    expect(diffCommands("h", { type: "hash", value: { a: "1", b: "2" } }, { type: "hash", value: { a: "1", c: "3" } })).toEqual([
      ["HSET", "h", "c", "3"],
      ["HDEL", "h", "b"],
    ]);
    expect(diffCommands("s", { type: "set", value: ["a", "b"] }, { type: "set", value: ["b", "c"] })).toEqual([
      ["SADD", "s", "c"],
      ["SREM", "s", "a"],
    ]);
    expect(diffCommands("l", { type: "list", value: ["a"] }, { type: "list", value: ["a"] })).toEqual([]);
    const stream = { type: "stream" as const, value: [{ id: "1-0", fields: { f: "v" } }, { id: "2-0", fields: { f: "w" } }] };
    expect(diffCommands("x", stream, { type: "stream", value: [stream.value[1]!, { id: "*", fields: { f: "new" } }] })).toEqual([
      ["XDEL", "x", "1-0"],
      ["XADD", "x", "*", "f", "new"],
    ]);
    expect(() => diffCommands("x", stream, { type: "stream", value: [{ id: "1-0", fields: { f: "changed" } }] })).toThrow(/can't be changed/);
  });

  it("previews commands the way redis-cli takes them", () => {
    expect(commandText(["HSET", "t:8", "name", "it's previewed", "q", 'a"b\n'])).toBe(`HSET t:8 name "it's previewed" q "a\\"b\\n"`);
    expect(commandText(["SET", "k", ""])).toBe(`SET k ""`);
  });
});

describe("query results", () => {
  it("shapes replies by command", () => {
    expect(toResults(["HGETALL", "h"], [b("a"), b("1"), b("b"), b("x")])[0]!.records).toEqual([
      { field: "a", value: 1 },
      { field: "b", value: "x" },
    ]);
    expect(toResults(["ZRANGE", "z", "0", "-1", "withscores"], [b("m"), b("1.5")])[0]!.records).toEqual([{ member: "m", score: 1.5 }]);
    const scanned = toResults(["SCAN", "0"], [b("17"), [b("a"), b("b")]])[0]!;
    expect(scanned).toMatchObject({ records: [{ key: "a" }, { key: "b" }], note: "Next cursor: 17" });
    const found = toResults(["FT.SEARCH", "idx", "*"], ["2", b("t:1"), [b("name"), b("one"), b("score"), b("1.5")], b("t:2"), [b("name"), b("two")]])[0]!;
    expect(found).toMatchObject({ records: [{ key: "t:1", name: "one", score: 1.5 }, { key: "t:2", name: "two" }], note: "2 matches in all" });
    expect(found.fields.map((f) => f.name)).toEqual(["key", "name", "score"]);
    // With WITHSCORES the search's own score takes the column, and a field called score moves aside.
    expect(toResults(["FT.SEARCH", "idx", "*", "WITHSCORES"], ["1", b("t:1"), b("0.5"), [b("score"), b("2")]])[0]!.records).toEqual([{ key: "t:1", score: 0.5, "@score": 2 }]);
    expect(toResults(["XRANGE", "s", "-", "+"], [[b("1-0"), [b("id"), b("x")]]])[0]!.records).toEqual([{ id: "1-0", "@id": "x" }]);
    expect(toResults(["GET", "a"], null)[0]!.records).toEqual([{ value: null }]);
    expect(toResults(["LRANGE", "l", "0", "-1"], [b("a"), b("b")])[0]!.records).toEqual([{ value: "a" }, { value: "b" }]);
  });

  it("keeps integers exact and shows bytes that aren't text as hex", () => {
    expect(plain("12")).toBe(12);
    expect(plain("9007199254740993")).toBe("9007199254740993");
    expect(plain(Buffer.from([0xff, 0x00]))).toBe("\\xff00");
    expect(plain(new Error("WRONGTYPE x"))).toBe("(error) WRONGTYPE x");
    expect(infoRows("# Server\r\nredis_version:8.0.2\r\nuptime_in_seconds:12\r\n")).toEqual([
      { section: "Server", field: "redis_version", value: "8.0.2" },
      { section: "Server", field: "uptime_in_seconds", value: 12 },
    ]);
  });
});

describe("errors", () => {
  const ctx = { operation: "write" as const, server: "h:6379", user: "app" };
  const reply = (message: string) => Object.assign(new Error(message), { name: "ReplyError" });

  it("maps Redis error replies and network errors to codes a user can act on", () => {
    expect(mapRedisError(reply("WRONGPASS invalid username-password pair or user is disabled."), ctx)).toMatchObject({ code: "auth-failed" });
    expect(mapRedisError(reply("NOAUTH Authentication required."), ctx)).toMatchObject({ code: "auth-failed", message: /needs a password/ });
    expect(mapRedisError(reply("NOPERM this user has no permissions to run the 'flushdb' command"), ctx)).toMatchObject({ code: "permission-denied" });
    expect(mapRedisError(reply("READONLY You can't write against a read only replica."), ctx)).toMatchObject({ code: "permission-denied" });
    expect(mapRedisError(reply("UNBLOCKED client unblocked via CLIENT UNBLOCK"), ctx)).toMatchObject({ code: "cancelled" });
    expect(mapRedisError(reply("ERR unknown command 'NOPE'"), { ...ctx, operation: "query" })).toMatchObject({ code: "query-failed" });
    expect(mapRedisError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), ctx)).toMatchObject({ code: "unreachable" });
    expect(mapRedisError(new Error("Connection is closed."), ctx)).toMatchObject({ code: "unreachable" });
  });
});

describe("isLocal", () => {
  const settings = (options: ConnectionConfig["options"]): ConnectionConfig => ({ id: "c", name: "c", engine: "redis", options, readOnly: false });
  it.each([["{}",true],["{\"url\":\"redis://[::1]:6380/2\"}",true],["{\"url\":\"rediss://cache.example.com:6380\"}",false],["{\"url\":\"not a url\"}",false]] as [string, boolean][])("%s is local: %s", (options, expected) => {
    expect(localityFactory.isLocal?.(settings(JSON.parse(options) as ConnectionConfig["options"]))).toBe(expected);
  });
});
