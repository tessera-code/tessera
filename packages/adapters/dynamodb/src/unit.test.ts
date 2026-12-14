import { describe, expect, it } from "vitest";
import type { ConnectionConfig } from "@tessera/core";
import { mapDynamoError } from "./errors.js";
import { parseSettings } from "./options.js";
import { compareRecords, decodeKey, encodeKey, inferFields, numberFrom, passes, toAttribute, toJson, toKeyAttribute } from "./values.js";
import localityFactory from "./index.js";

const config = (options: ConnectionConfig["options"]): ConnectionConfig => ({
  id: "00000000-0000-4000-8000-000000000001",
  name: "Test",
  engine: "dynamodb",
  options,
  readOnly: false,
});

describe("settings", () => {
  it("signs in with the SDK's own chain by default, with an optional profile", () => {
    expect(parseSettings(config({ region: "eu-west-1", profile: "work" }))).toMatchObject({ region: "eu-west-1", auth: "default", profile: "work" });
    expect(parseSettings(config({}))).toMatchObject({ region: "us-east-1", auth: "default" });
  });

  it("signs in with an access key, which needs its ID", () => {
    expect(parseSettings(config({ region: "us-east-1", auth: "keys", accessKeyId: "AKIA1" }))).toMatchObject({ auth: "keys", accessKeyId: "AKIA1" });
    expect(() => parseSettings(config({ auth: "keys" }))).toThrow(/access key ID/);
  });

  it("checks the region and endpoint", () => {
    expect(() => parseSettings(config({ region: "Frankfurt" }))).toThrow(/region name/);
    // DynamoDB Local takes any region.
    expect(parseSettings(config({ region: "local", endpoint: "http://localhost:8000/" }))).toMatchObject({ region: "local", endpoint: "http://localhost:8000" });
    expect(() => parseSettings(config({ endpoint: "localhost:8000" }))).toThrow(/http/);
    expect(() => parseSettings(config({ endpoint: "http://me:pw@localhost:8000" }))).toThrow(/password/);
  });
});

describe("errors", () => {
  const ctx = { operation: "write" as const, server: "http://localhost:8000" };
  const aws = (name: string, message = name) => Object.assign(new Error(message), { name, $metadata: {} });

  it("maps service errors by name", () => {
    expect(mapDynamoError(aws("UnrecognizedClientException"), ctx)).toMatchObject({ code: "auth-failed" });
    expect(mapDynamoError(aws("AccessDeniedException"), ctx)).toMatchObject({ code: "permission-denied" });
    expect(mapDynamoError(aws("ResourceNotFoundException"), ctx)).toMatchObject({ code: "not-found" });
    expect(mapDynamoError(aws("ConditionalCheckFailedException"), ctx)).toMatchObject({ code: "constraint-violation" });
    expect(mapDynamoError(aws("ValidationException"), ctx)).toMatchObject({ code: "invalid-input" });
    expect(mapDynamoError(aws("ValidationException"), { ...ctx, operation: "query" })).toMatchObject({ code: "query-failed" });
    expect(mapDynamoError(aws("ProvisionedThroughputExceededException"), ctx)).toMatchObject({ code: "timeout" });
    expect(mapDynamoError(aws("AbortError"), ctx)).toMatchObject({ code: "cancelled" });
  });

  it("maps network failures, and leaves unknown errors alone", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    expect(mapDynamoError(refused, ctx)).toMatchObject({ code: "unreachable" });
    const odd = new RangeError("odd");
    expect(mapDynamoError(odd, ctx)).toBe(odd);
  });
});

describe("values", () => {
  it("keeps numbers exact", () => {
    expect(numberFrom("42")).toBe(42);
    expect(numberFrom("12.50")).toBe(12.5);
    expect(numberFrom("9007199254740993")).toBe("9007199254740993");
    expect(numberFrom("0.12345678901234567")).toBe("0.12345678901234567");
    expect(numberFrom("1E+3")).toBe(1000);
  });

  it("turns attributes into plain JSON data", () => {
    expect(
      toJson({
        M: {
          s: { S: "a" },
          n: { N: "1.5" },
          b: { B: new Uint8Array([0x0a, 0x1b]) },
          ok: { BOOL: true },
          none: { NULL: true },
          l: { L: [{ N: "1" }, { S: "x" }] },
          ss: { SS: ["a", "b"] },
          ns: { NS: ["1", "2"] },
        },
      }),
    ).toEqual({ s: "a", n: 1.5, b: "0x0a1b", ok: true, none: null, l: [1, "x"], ss: ["a", "b"], ns: [1, 2] });
  });

  it("infers fields, keeping the key first", () => {
    const key = [{ name: "pk", type: "string", nullable: false, isPrimaryKey: true }];
    const fields = inferFields(
      [
        { pk: { S: "a" }, n: { N: "1" }, x: { S: "s" } },
        { pk: { S: "b" }, n: { N: "2" }, x: { N: "3" }, gone: { NULL: true } },
      ],
      key,
    );
    expect(fields).toEqual([
      ...key,
      { name: "gone", type: "null", nullable: true, isPrimaryKey: false },
      { name: "n", type: "number", nullable: false, isPrimaryKey: false },
      { name: "x", type: "mixed", nullable: false, isPrimaryKey: false },
    ]);
  });

  it("turns grid values into attributes, following the field's type", () => {
    expect(toAttribute("42", "number", "n")).toEqual({ N: "42" });
    expect(toAttribute(42, "string", "s")).toEqual({ S: "42" });
    expect(toAttribute("true", "boolean", "b")).toEqual({ BOOL: true });
    expect(toAttribute("0x0a1b", "binary", "b")).toEqual({ B: new Uint8Array([0x0a, 0x1b]) });
    expect(toAttribute('["a","b"]', "string set", "tags")).toEqual({ SS: ["a", "b"] });
    expect(toAttribute([1, 2], "number set", "ns")).toEqual({ NS: ["1", "2"] });
    expect(toAttribute({ a: 1, b: [true] }, undefined, "m")).toEqual({ M: { a: { N: "1" }, b: { L: [{ BOOL: true }] } } });
    expect(toAttribute(null, "number", "n")).toEqual({ NULL: true });
    expect(toKeyAttribute(7, "N", "id")).toEqual({ N: "7" });
  });

  it("refuses values that don't fit, naming the field", () => {
    expect(() => toAttribute("12,5", "number", "price")).toThrow(/"price" needs a number/);
    expect(() => toAttribute([], "string set", "tags")).toThrow(/no empty sets/);
    expect(() => toAttribute(["a", "a"], "string set", "tags")).toThrow(/repeats/);
    expect(() => toAttribute("xyz", "binary", "b")).toThrow(/hex/);
    expect(() => toKeyAttribute(null, "S", "pk")).toThrow(/needs a value for "pk"/);
  });

  it("filters and sorts as every engine does", () => {
    const row = { id: 7, name: "Name-007", score: null };
    expect(passes(row, { field: "id", op: "eq", value: "7" })).toBe(true);
    expect(passes(row, { field: "name", op: "contains", value: "name-0" })).toBe(true);
    expect(passes(row, { field: "score", op: "isNull" })).toBe(true);
    expect(passes(row, { field: "score", op: "gt", value: 1 })).toBe(false);
    const rows = [{ a: 2 }, { a: null }, { a: 1 }];
    expect(rows.sort((x, y) => compareRecords(x, y, [{ field: "a", direction: "asc" }]))).toEqual([{ a: 1 }, { a: 2 }, { a: null }]);
  });

  it("writes page positions as text and reads them back", () => {
    const key = { pk: { S: "a" }, n: { N: "1" }, b: { B: new Uint8Array([1, 2]) } };
    expect(decodeKey(encodeKey(key))).toEqual(key);
    expect(decodeKey("not a key")).toBeUndefined();
  });
});

describe("isLocal", () => {
  const settings = (options: ConnectionConfig["options"]): ConnectionConfig => ({ id: "c", name: "c", engine: "dynamodb", options, readOnly: false });
  it.each([["{\"region\":\"eu-west-1\"}",false],["{\"region\":\"eu-west-1\",\"endpoint\":\"http://localhost:8000\"}",true],["{\"region\":\"eu-west-1\",\"endpoint\":\"https://dynamodb.eu-west-1.amazonaws.com\"}",false]] as [string, boolean][])("%s is local: %s", (options, expected) => {
    expect(localityFactory.isLocal?.(settings(JSON.parse(options) as ConnectionConfig["options"]))).toBe(expected);
  });
});
