import { describe, expect, it } from "vitest";
import { Binary, BSONRegExp, Decimal128, Double, Int32, Long, ObjectId, UUID } from "mongodb";
import { parseMongoValue, type ConnectionConfig, type FieldInfo } from "@tessera/core";
import { mapMongoError, type ErrorContext } from "./errors.js";
import { filterOf } from "./index.js";
import { clientConfig, parseSettings, serverOf, urlHasPassword } from "./options.js";
import { shellLiteral } from "./preview.js";
import { toBson } from "./shell.js";
import { fromCell, inferFields, keyMatch, literalValue, toCell, toNested, toRecord } from "./values.js";
import localityFactory from "./index.js";

const config = (options: ConnectionConfig["options"], readOnly = false): ConnectionConfig => ({
  id: "00000000-0000-4000-8000-000000000000",
  name: "x",
  engine: "mongodb",
  options,
  readOnly,
});

describe("settings", () => {
  it("connects to one server through an SSH tunnel", () => {
    const via = { host: "127.0.0.1", port: 40004 };
    const fields = clientConfig({ ...parseSettings(config({ host: "mongo.example.com", sslMode: "verify-full" })), via }, "pw");
    expect(fields).toMatchObject({ url: "mongodb://127.0.0.1:40004/", options: { directConnection: true, tls: true, servername: "mongo.example.com" } });
    const cert = (name: string) => ({ subject: { CN: name }, subjectaltname: `DNS:${name}` }) as unknown as import("node:tls").PeerCertificate;
    expect(fields.options.checkServerIdentity!("127.0.0.1", cert("mongo.example.com"))).toBeUndefined();
    expect(fields.options.checkServerIdentity!("127.0.0.1", cert("other.example.com"))).toBeInstanceOf(Error);

    const url = parseSettings(config({ url: "mongodb://app@[fd00::5]:27018/shop?authSource=admin" }));
    expect(serverOf(url)).toEqual({ host: "fd00::5", port: 27018 });
    expect(clientConfig({ ...url, via }, "pw").url).toBe("mongodb://app@127.0.0.1:40004/shop?authSource=admin");
    expect(serverOf(parseSettings(config({ url: "mongodb://db.internal" })))).toEqual({ host: "db.internal", port: 27017 });
    expect(() => serverOf(parseSettings(config({ url: "mongodb+srv://cluster.example.net" })))).toThrow(/can.t go through/);
    expect(() => serverOf(parseSettings(config({ url: "mongodb://a:1,b:2/?replicaSet=rs" })))).toThrow(/one host/);
  });

  it("defaults to this computer without TLS, and turns TLS on for other hosts", () => {
    expect(parseSettings(config({}))).toEqual({ host: "localhost", port: 27017, directConnection: false, readOnly: false });
    expect(clientConfig(parseSettings(config({})), undefined)).toMatchObject({ url: "mongodb://localhost:27017/", options: { tls: false } });
    expect(clientConfig(parseSettings(config({ host: "db.example.com" })), "pw").options).toMatchObject({ tls: true, tlsAllowInvalidCertificates: true });
    expect(clientConfig(parseSettings(config({ host: "db.example.com", sslMode: "verify-full", user: "app" })), "pw").options).toMatchObject({
      tls: true,
      auth: { username: "app", password: "pw" },
    });
    expect(clientConfig(parseSettings(config({ host: "::1", directConnection: true })), undefined)).toMatchObject({
      url: "mongodb://[::1]:27017/",
      options: { directConnection: true },
    });
  });

  it("uses a connection string as given, with the keychain password for its user", () => {
    const { url, options } = clientConfig(parseSettings(config({ url: "mongodb+srv://app%40x@cluster.example.net/shop" })), "pw");
    expect(url).toBe("mongodb+srv://app%40x@cluster.example.net/shop");
    expect(options.auth).toEqual({ username: "app@x", password: "pw" });
    expect(options.tls).toBeUndefined();
  });

  it("refuses passwords in connection strings, and other mistakes", () => {
    expect(urlHasPassword("mongodb://app:secret@h/db")).toBe(true);
    expect(urlHasPassword("mongodb://app@h/db")).toBe(false);
    expect(() => parseSettings(config({ url: "mongodb://app:secret@h/db" }))).toThrow(/Password field/);
    expect(() => parseSettings(config({ url: "postgres://h" }))).toThrow(/mongodb:\/\//);
    expect(() => parseSettings(config({ host: "a,b" }))).toThrow(/connection string/);
    expect(() => parseSettings(config({ port: 0 }))).toThrow(/Port/);
  });
});

describe("mapMongoError", () => {
  const ctx: ErrorContext = { operation: "write", server: "db:27017", user: "app" };
  const server = (code: number, message = `server says ${code}`) => Object.assign(new Error(message), { name: "MongoServerError", code });

  it.each([
    [18, "auth-failed", /Wrong user name or password for app on db:27017/],
    [13, "permission-denied", /permission/],
    [11000, "constraint-violation", /already exists/],
    [121, "constraint-violation", /validation rules/],
    [66, "invalid-input", /_id can't be changed/],
    [11601, "cancelled", /cancelled/],
    [50, "timeout", /too long/],
  ])("maps server error %i to %s", (code, expected, message) => {
    expect(mapMongoError(server(code), ctx)).toMatchObject({ code: expected, message: expect.stringMatching(message) });
  });

  it("explains servers it can't reach, and shows the server's message in the query editor", () => {
    const selection = (message: string) => Object.assign(new Error(message), { name: "MongoServerSelectionError" });
    expect(mapMongoError(selection("connect ECONNREFUSED 127.0.0.1:1"), ctx)).toMatchObject({ code: "unreachable", message: /server is running/ });
    expect(mapMongoError(selection("getaddrinfo ENOTFOUND nope"), ctx)).toMatchObject({ code: "unreachable", message: /host name/ });
    expect(mapMongoError(selection("Server selection timed out after 10000 ms"), { ...ctx, tls: true })).toMatchObject({ code: "timeout", message: /TLS to "Off"/ });
    expect(mapMongoError(server(2, "unknown operator: $nope"), { ...ctx, operation: "query" })).toMatchObject({ code: "query-failed", message: "unknown operator: $nope" });
    const plain = new Error("not from the driver");
    expect(mapMongoError(plain, ctx)).toBe(plain);
  });
});

describe("values", () => {
  const id = new ObjectId("65f1c0ffee00000000000001");
  const at = new Date("2026-12-01T10:15:30.123Z");

  it("shows a document's own values as plain text and numbers", () => {
    expect(
      toRecord({
        _id: id,
        at,
        n: new Int32(5),
        d: new Double(2),
        big: Long.fromString("9007199254740993"),
        small: Long.fromNumber(42),
        money: Decimal128.fromString("12.30"),
        raw: new Binary(Buffer.from([1, 255])),
        uid: new UUID("12345678-1234-4234-8234-123456789abc"),
        nan: new Double(NaN),
      }),
    ).toEqual({
      _id: "65f1c0ffee00000000000001",
      at: "2026-12-01T10:15:30.123Z",
      n: 5,
      d: 2,
      big: "9007199254740993",
      small: 42,
      money: "12.30",
      raw: "\\x01ff",
      uid: "12345678-1234-4234-8234-123456789abc",
      nan: "NaN",
    });
  });

  it("keeps types inside objects and arrays as Extended JSON", () => {
    expect(toCell({ ref: id, when: at, tags: ["a", Long.fromString("9007199254740993")], price: Decimal128.fromString("1.5") })).toEqual({
      ref: { $oid: "65f1c0ffee00000000000001" },
      when: { $date: "2026-12-01T10:15:30.123Z" },
      tags: ["a", { $numberLong: "9007199254740993" }],
      price: { $numberDecimal: "1.5" },
    });
    expect(toNested(new BSONRegExp("^a", "i"))).toEqual({ $regularExpression: { pattern: "^a", options: "i" } });
  });

  it("infers fields from documents: _id first, numbers widened, mixed types and missing fields noticed", () => {
    expect(inferFields([{ name: "a", _id: id, n: new Int32(1), x: "s" }, { _id: id, name: "b", n: new Double(1.5), x: 2, extra: null }])).toEqual([
      { name: "_id", type: "objectId", nullable: false, isPrimaryKey: true },
      { name: "name", type: "string", nullable: false, isPrimaryKey: false },
      { name: "n", type: "double", nullable: false, isPrimaryKey: false },
      { name: "x", type: "mixed", nullable: false, isPrimaryKey: false },
      { name: "extra", type: "null", nullable: true, isPrimaryKey: false },
    ]);
  });

  it("turns edited text back into the field's type", () => {
    expect(fromCell("_id", "objectId", "65f1c0ffee00000000000001")).toEqual(id);
    expect(fromCell("at", "date", "2026-12-01T10:15:30.123Z")).toEqual(at);
    expect(fromCell("m", "decimal", "12.30")).toEqual(Decimal128.fromString("12.30"));
    expect(fromCell("l", "long", "9007199254740993")).toEqual(Long.fromString("9007199254740993"));
    expect(fromCell("d", "double", 3)).toEqual(new Double(3));
    expect(fromCell("b", "binary", "\\x01ff")).toEqual(new Binary(Buffer.from([1, 255])));
    expect(fromCell("o", "object", { ref: { $oid: "65f1c0ffee00000000000001" } })).toEqual({ ref: id });
    expect(fromCell("s", "string", "65f1c0ffee00000000000001")).toBe("65f1c0ffee00000000000001");
    expect(() => fromCell("_id", "objectId", "nope")).toThrow(/24 hexadecimal/);
    expect(() => fromCell("at", "date", "soon")).toThrow(/a date/);
  });

  it("matches a hex _id of unknown type as either, and never lets a value carry operators", () => {
    expect(keyMatch("_id", "mixed", "65f1c0ffee00000000000001")).toEqual({ $in: ["65f1c0ffee00000000000001", id] });
    expect(keyMatch("_id", "int", 5)).toEqual(new Int32(5));
    expect(() => literalValue("name", "string", { $ne: null })).toThrow(/operators/);
  });
});

describe("grid filters", () => {
  const fields: FieldInfo[] = [
    { name: "_id", type: "objectId", nullable: false, isPrimaryKey: true },
    { name: "total", type: "double", nullable: true, isPrimaryKey: false },
  ];

  it("become queries, with values converted by field type", () => {
    expect(filterOf([{ field: "_id", op: "eq", value: "65f1c0ffee00000000000001" }], fields)).toEqual({ _id: new ObjectId("65f1c0ffee00000000000001") });
    expect(
      filterOf(
        [
          { field: "total", op: "gt", value: 5 },
          { field: "total", op: "isNull" },
        ],
        fields,
      ),
    ).toEqual({ $and: [{ total: { $gt: new Double(5) } }, { total: null }] });
    expect(filterOf([{ field: "total", op: "contains", value: "1.5(" }], fields)).toEqual({
      $expr: { $regexMatch: { input: { $convert: { input: "$total", to: "string", onError: "", onNull: "" } }, regex: "1\\.5\\(", options: "i" } },
    });
  });

  it("refuse operator names as fields", () => {
    expect(() => filterOf([{ field: "$where", op: "eq", value: "sleep(1000)" }], fields)).toThrow(/isn't a field name/);
  });
});

describe("shell values and previews", () => {
  it("builds BSON from shell syntax, and writes it back the shell's way", () => {
    const value = toBson(parseMongoValue(`{ _id: ObjectId("65f1c0ffee00000000000001"), at: ISODate("2026-12-01T00:00:00Z"), n: NumberLong("9007199254740993"), m: NumberDecimal("1.50"), r: /^a/gi, "odd key": "it's" }`));
    expect(value).toEqual({
      _id: new ObjectId("65f1c0ffee00000000000001"),
      at: new Date("2026-12-01T00:00:00Z"),
      n: Long.fromString("9007199254740993"),
      m: Decimal128.fromString("1.50"),
      r: new BSONRegExp("^a", "i"),
      "odd key": "it's",
    });
    expect(shellLiteral(value)).toBe(
      `{ _id: ObjectId("65f1c0ffee00000000000001"), at: ISODate("2026-12-01T00:00:00.000Z"), n: NumberLong("9007199254740993"), m: NumberDecimal("1.50"), r: {"$regularExpression":{"pattern":"^a","options":"i"}}, "odd key": "it's" }`,
    );
    expect(() => toBson(parseMongoValue('Eval("x")'))).toThrow(/isn't supported/);
    expect(() => toBson(parseMongoValue('ObjectId("nope")'))).toThrow(/isn't valid/);
  });
});

describe("documents for the editor", () => {
  it("round-trip through Extended JSON, keeping number types the JSON can't show", async () => {
    const { fromDocumentJson, keepNumberTypes, sameId, toDocumentJson } = await import("./documents.js");
    const id = new ObjectId("65f1c0ffee00000000000001");
    const before = { _id: id, price: new Double(2), n: new Int32(3), big: Long.fromNumber(7), nested: { d: new Double(1) }, list: [new Double(5)] };
    const json = toDocumentJson(before);
    expect(json).toEqual({ _id: { $oid: "65f1c0ffee00000000000001" }, price: 2, n: 3, big: 7, nested: { d: 1 }, list: [5] });
    const after = keepNumberTypes(fromDocumentJson({ ...json, price: 4, added: 1 }), before);
    expect(after).toEqual({ _id: id, price: new Double(4), n: 3, big: Long.fromNumber(7), nested: { d: new Double(1) }, list: [new Double(5)], added: 1 });
    expect(sameId(id, new ObjectId("65f1c0ffee00000000000001"))).toBe(true);
    expect(sameId(id, "65f1c0ffee00000000000001")).toBe(false);
    expect(() => fromDocumentJson([] as never)).toThrow(/JSON object/);
    expect(() => fromDocumentJson({ _id: { $oid: "nope" } })).toThrow(/Extended JSON/);
  });
});

describe("isLocal", () => {
  const settings = (options: ConnectionConfig["options"]): ConnectionConfig => ({ id: "c", name: "c", engine: "mongodb", options, readOnly: false });
  it.each([["{\"host\":\"localhost\"}",true],["{\"url\":\"mongodb://localhost:27017,127.0.0.1:27018/?replicaSet=rs0\"}",true],["{\"url\":\"mongodb://localhost,db2.example.com/\"}",false],["{\"url\":\"mongodb+srv://cluster0.example.net/\"}",false]] as [string, boolean][])("%s is local: %s", (options, expected) => {
    expect(localityFactory.isLocal?.(settings(JSON.parse(options) as ConnectionConfig["options"]))).toBe(expected);
  });
});
