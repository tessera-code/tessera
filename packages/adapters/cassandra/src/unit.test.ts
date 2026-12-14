import cassandra from "cassandra-driver";
import { describe, expect, it } from "vitest";
import type { ConnectionConfig } from "@tessera/core";
import { analyzeCql, slashCommentsAsDashes } from "./cql.js";
import { mapCassandraError } from "./errors.js";
import factory, { quote } from "./index.js";
import { parseSettings } from "./options.js";
import { compareRecords, compareValues, passes, prepareValue, toJsonSafe, typeName, type ColumnType } from "./values.js";
import localityFactory from "./index.js";

const { types } = cassandra;
const t = types.dataTypes;

const config = (options: ConnectionConfig["options"]): ConnectionConfig => ({
  id: "00000000-0000-4000-8000-000000000001",
  name: "Test",
  engine: "cassandra",
  options,
  readOnly: false,
});

describe("settings", () => {
  it("has defaults, and keeps what is given", () => {
    expect(parseSettings(config({}))).toMatchObject({ host: "localhost", port: 9042, dataCenter: "datacenter1", sslMode: "disable" });
    expect(parseSettings(config({ host: " db1 ", port: 9142, dataCenter: "dc2", keyspace: "shop", user: "app", sslMode: "verify-full" }))).toMatchObject({
      host: "db1",
      port: 9142,
      dataCenter: "dc2",
      keyspace: "shop",
      user: "app",
      sslMode: "verify-full",
    });
  });

  it("refuses several hosts, bad ports and unknown TLS modes", () => {
    expect(() => parseSettings(config({ host: "a,b" }))).toThrow(/one name/);
    expect(() => parseSettings(config({ port: 70000 }))).toThrow(/Port/);
    expect(() => parseSettings(config({ sslMode: "maybe" }))).toThrow(/TLS/);
  });

  it("tunnels to the one host given", () => {
    expect(factory.tunnelTarget!(config({ host: "db1", port: 9043 }))).toEqual({ host: "db1", port: 9043 });
  });
});

describe("errors", () => {
  const ctx = { operation: "write" as const, server: "db1:9042", user: "app" };
  const response = (code: number, message: string) => Object.assign(new Error(message), { name: "ResponseError", code });

  it("maps server errors by their protocol code", () => {
    expect(mapCassandraError(response(0x2100, "no SELECT on x"), ctx)).toMatchObject({ code: "permission-denied" });
    expect(mapCassandraError(response(0x1200, "read timeout"), ctx)).toMatchObject({ code: "timeout" });
    expect(mapCassandraError(response(0x2000, "line 1:0 no viable alternative"), ctx)).toMatchObject({ code: "query-failed" });
    expect(mapCassandraError(response(0x2200, "unconfigured table nope"), ctx)).toMatchObject({ code: "not-found" });
    expect(mapCassandraError(response(0x2200, "Invalid INTEGER constant"), ctx)).toMatchObject({ code: "invalid-input" });
    expect(mapCassandraError(response(0x2200, "Invalid INTEGER constant"), { ...ctx, operation: "query" })).toMatchObject({ code: "query-failed" });
  });

  it("maps a failure to reach any node by the node's own error", () => {
    const auth = Object.assign(new Error("Provided username app and/or password are incorrect"), { name: "AuthenticationError" });
    const none = Object.assign(new Error("All host(s) tried for query failed"), { name: "NoHostAvailableError", innerErrors: { "db1:9042": auth } });
    expect(mapCassandraError(none, ctx)).toMatchObject({ code: "auth-failed", message: expect.stringContaining("as app") });
    const empty = Object.assign(new Error("All host(s) tried for query failed"), { name: "NoHostAvailableError", innerErrors: {} });
    expect(mapCassandraError(empty, ctx)).toMatchObject({ code: "unreachable" });
  });

  it("leaves unknown errors alone", () => {
    const odd = new RangeError("odd");
    expect(mapCassandraError(odd, ctx)).toBe(odd);
  });
});

describe("values", () => {
  it("names types as CQL writes them", () => {
    expect(typeName({ code: t.varchar })).toBe("text");
    expect(typeName({ code: t.map, info: [{ code: t.text }, { code: t.list, info: { code: t.int } }] })).toBe("map<text, list<int>>");
    expect(typeName({ code: t.tuple, info: [{ code: t.int }, { code: t.uuid }] })).toBe("tuple<int, uuid>");
    expect(typeName({ code: t.udt, info: { name: "address", fields: [] } })).toBe("address");
  });

  it("turns what the driver returns into plain JSON data", () => {
    expect(toJsonSafe(types.Long.fromNumber(42))).toBe(42);
    expect(toJsonSafe(types.Long.fromString("9223372036854775807"))).toBe("9223372036854775807");
    expect(toJsonSafe(types.Integer.fromString("123456789012345678901234567890"))).toBe("123456789012345678901234567890");
    expect(toJsonSafe(types.BigDecimal.fromString("12.50"))).toBe("12.50");
    expect(toJsonSafe(new Date(Date.UTC(2024, 1, 29, 13, 45, 6)))).toBe("2024-02-29T13:45:06.000Z");
    expect(toJsonSafe(types.LocalDate.fromString("2024-02-29"))).toBe("2024-02-29");
    expect(toJsonSafe(Buffer.from([0x0a, 0x1b]))).toBe("0x0a1b");
    expect(toJsonSafe(types.Uuid.fromString("6ba7b810-9dad-11d1-80b4-00c04fd430c8"))).toBe("6ba7b810-9dad-11d1-80b4-00c04fd430c8");
    expect(toJsonSafe(types.InetAddress.fromString("10.0.0.1"))).toBe("10.0.0.1");
    expect(toJsonSafe(types.Tuple.fromArray([1, "a"]))).toEqual([1, "a"]);
    expect(toJsonSafe({ tags: [types.Long.fromNumber(1)], when: null })).toEqual({ tags: [1], when: null });
    expect(toJsonSafe(new Map([[types.Long.fromNumber(1), "one"]]))).toEqual({ 1: "one" });
    expect(toJsonSafe(Number.NaN)).toBe("NaN");
    expect(toJsonSafe(undefined)).toBeNull();
  });

  it("turns grid values and typed text into what the driver sends", () => {
    const as = (value: unknown, type: ColumnType) => prepareValue(value, type, "c");
    expect(as(null, { code: t.int })).toBeNull();
    expect(as("42", { code: t.int })).toBe(42);
    expect(as(7, { code: t.text })).toBe("7");
    expect(String(as("9223372036854775807", { code: t.bigint }))).toBe("9223372036854775807");
    expect(String(as(12, { code: t.bigint }))).toBe("12");
    expect(as("2.5", { code: t.double })).toBe(2.5);
    expect(String(as(2.5, { code: t.decimal }))).toBe("2.5");
    expect(as("TRUE", { code: t.boolean })).toBe(true);
    expect(as(0, { code: t.boolean })).toBe(false);
    expect((as("2024-02-29 13:45:06", { code: t.timestamp }) as Date).toISOString()).toBe("2024-02-29T13:45:06.000Z");
    expect((as("2024-02-29T13:45:06+02:00", { code: t.timestamp }) as Date).toISOString()).toBe("2024-02-29T11:45:06.000Z");
    expect(String(as("2024-02-29", { code: t.date }))).toBe("2024-02-29");
    expect(as("0x0a1b", { code: t.blob })).toEqual(Buffer.from([0x0a, 0x1b]));
    expect(as("[1, 2]", { code: t.list, info: { code: t.int } })).toEqual([1, 2]);
    const map = as({ 1: "one" }, { code: t.map, info: [{ code: t.int }, { code: t.text }] }) as Map<unknown, unknown>;
    expect([...map]).toEqual([[1, "one"]]);
    expect(as({ street: "Main" }, { code: t.udt, info: { name: "address", fields: [{ name: "street", type: { code: t.text } }] } })).toEqual({ street: "Main" });
  });

  it("refuses values that don't fit, naming the column", () => {
    const as = (value: unknown, type: ColumnType) => () => prepareValue(value, type, "amount");
    expect(as("1.5", { code: t.int })).toThrow(/"amount" needs a whole number/);
    expect(as(2 ** 31, { code: t.int })).toThrow(/whole number/);
    expect(as("abc", { code: t.bigint })).toThrow(/whole number/);
    expect(as("99999999999999999999", { code: t.bigint })).toThrow(/64 bits/);
    expect(as("12,5", { code: t.double })).toThrow(/a number/);
    expect(as("yes", { code: t.boolean })).toThrow(/true or false/);
    expect(as("not a uuid", { code: t.uuid })).toThrow(/valid uuid/);
    expect(as("29/02/2024", { code: t.date })).toThrow(/a date/);
    expect(as("xyz", { code: t.blob })).toThrow(/hex/);
    expect(as({ city: "x" }, { code: t.udt, info: { name: "address", fields: [{ name: "street", type: { code: t.text } }] } })).toThrow(/only the fields street/);
  });

  it("filters and sorts as every engine does", () => {
    const row = { id: 7, name: "Name-007", score: null, big: "9007199254740993" };
    expect(passes(row, { field: "id", op: "eq", value: 7 })).toBe(true);
    expect(passes(row, { field: "id", op: "eq", value: "7" })).toBe(true);
    expect(passes(row, { field: "id", op: "lt", value: 8 })).toBe(true);
    expect(passes(row, { field: "name", op: "contains", value: "name-0" })).toBe(true);
    expect(passes(row, { field: "score", op: "isNull" })).toBe(true);
    expect(passes(row, { field: "score", op: "gt", value: 1 })).toBe(false);
    expect(passes(row, { field: "big", op: "gt", value: "9007199254740992" })).toBe(true);
    expect(compareValues(null, 1)).toBeGreaterThan(0);
    const rows = [{ a: 2, b: "x" }, { a: 1, b: "y" }, { a: 2, b: "a" }];
    expect(rows.sort((x, y) => compareRecords(x, y, [{ field: "a", direction: "desc" }, { field: "b", direction: "asc" }]))).toEqual([
      { a: 2, b: "a" },
      { a: 2, b: "x" },
      { a: 1, b: "y" },
    ]);
  });
});

describe("CQL", () => {
  it("splits and classifies statements", () => {
    expect(analyzeCql("SELECT * FROM ks.t; USE ks; LIST ROLES; TRUNCATE ks.t; DROP TABLE ks.t").map((s) => [s.command, s.kind, Boolean(s.destructive)])).toEqual([
      ["SELECT", "read", false],
      ["USE", "control", false],
      ["LIST", "read", false],
      ["TRUNCATE", "write", true],
      ["DROP", "write", true],
    ]);
  });

  it("keeps a batch whole", () => {
    const text = "BEGIN UNLOGGED BATCH\n  INSERT INTO t (id) VALUES (1);\n  DELETE FROM t WHERE id = 2;\nAPPLY BATCH;\nSELECT * FROM t;";
    const statements = analyzeCql(text);
    expect(statements.map((s) => [s.command, s.kind])).toEqual([
      ["BATCH", "write"],
      ["SELECT", "read"],
    ]);
    expect(statements[0]!.text).toMatch(/^BEGIN UNLOGGED BATCH[\s\S]*APPLY BATCH$/);
  });

  it("knows // comments and $$ bodies", () => {
    expect(slashCommentsAsDashes("SELECT '//x' // it's here\nFROM t")).toBe("SELECT '//x' -- it's here\nFROM t");
    const fn = "CREATE FUNCTION ks.f(n int) RETURNS NULL ON NULL INPUT RETURNS int LANGUAGE java AS $$ int x = n; return x; $$; SELECT 1 FROM t";
    expect(analyzeCql(fn).map((s) => s.command)).toEqual(["CREATE", "SELECT"]);
  });

  it("quotes names", () => {
    expect(quote('My "Table"')).toBe('"My ""Table"""');
  });
});

describe("isLocal", () => {
  const settings = (options: ConnectionConfig["options"]): ConnectionConfig => ({ id: "c", name: "c", engine: "cassandra", options, readOnly: false });
  it.each([["{}",true],["{\"host\":\"cassandra-1.example.com\"}",false]] as [string, boolean][])("%s is local: %s", (options, expected) => {
    expect(localityFactory.isLocal?.(settings(JSON.parse(options) as ConnectionConfig["options"]))).toBe(expected);
  });
});

describe("paid CQL statements", () => {
  it("marks creating keyspaces and tables, and role management, but not data or batches", () => {
    const paid = analyzeCql(
      "CREATE KEYSPACE k WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}; CREATE ROLE r; GRANT SELECT ON k.t TO r; INSERT INTO k.t (id) VALUES (1); BEGIN BATCH INSERT INTO k.t (id) VALUES (2); APPLY BATCH; DROP TABLE k.t",
    ).map((s) => s.paid);
    expect(paid).toEqual(["Creating tables and other objects", "Managing users and permissions", "Managing users and permissions", undefined, undefined, undefined]);
  });
});
