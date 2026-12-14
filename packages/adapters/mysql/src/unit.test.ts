import { describe, expect, it } from "vitest";
import type { ConnectionConfig, FieldInfo } from "@tessera/core";
import { mapMysqlError, type ErrorContext } from "./errors.js";
import { statementResults } from "./index.js";
import { connectionConfig, parseSettings } from "./options.js";
import { changeStatements, ident, inlineSql, keyCondition, orderClause, prepareValue, whereClause } from "./sql.js";
import { toJsonSafe, typeName } from "./values.js";
import localityFactory from "./index.js";

const config = (options: ConnectionConfig["options"], readOnly = false): ConnectionConfig => ({
  id: "00000000-0000-4000-8000-000000000000",
  name: "x",
  engine: "mysql",
  options,
  readOnly,
});

describe("settings", () => {
  it("fills in defaults, with SSL required for remote hosts only", () => {
    expect(parseSettings(config({ host: "localhost" }))).toEqual({ host: "localhost", port: 3306, user: "root", sslMode: "disable", readOnly: false });
    expect(parseSettings(config({ host: "db.example.com", database: "shop" }))).toMatchObject({ sslMode: "require", database: "shop" });
    expect(() => parseSettings(config({}))).toThrow(/host/);
    expect(() => parseSettings(config({ host: "h", port: 0 }))).toThrow(/port/);
  });

  it("never lets the server read local files, and counts matched rows on UPDATE", () => {
    const c = connectionConfig(parseSettings(config({ host: "h", sslMode: "verify-full" })), "pw");
    expect(c.flags).toEqual(["+FOUND_ROWS", "-LOCAL_FILES"]);
    expect(c.ssl).toEqual({ rejectUnauthorized: true });
    expect(c.dateStrings).toBe(true);
    expect(connectionConfig(parseSettings(config({ host: "localhost" })), undefined).ssl).toBeUndefined();
  });

  it("opens its socket to an SSH tunnel's local port, keeping the server's name for TLS", async () => {
    const { createServer } = await import("node:net");
    const server = createServer((s) => s.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as import("node:net").AddressInfo).port;
    try {
      const c = connectionConfig({ ...parseSettings(config({ host: "db.example.com" })), via: { host: "127.0.0.1", port } }, "pw");
      expect(c).toMatchObject({ host: "db.example.com", port: 3306 });
      const socket = (c.stream as () => import("node:net").Socket)();
      await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
      expect(socket.remotePort).toBe(port);
      socket.destroy();
      expect(connectionConfig(parseSettings(config({ host: "h" })), "pw").stream).toBeUndefined();
    } finally {
      server.close();
    }
  });

  it("fetches MySQL 8's sign-in key without TLS only for this computer", () => {
    expect(connectionConfig(parseSettings(config({ host: "localhost" })), "pw").allowPublicKeyRetrieval).toBe(true);
    expect(connectionConfig(parseSettings(config({ host: "db.example.com", sslMode: "disable" })), "pw").allowPublicKeyRetrieval).toBeUndefined();
    expect(connectionConfig(parseSettings(config({ host: "localhost", sslMode: "require" })), "pw").allowPublicKeyRetrieval).toBeUndefined();
  });
});

describe("mapMysqlError", () => {
  const ctx: ErrorContext = { operation: "write", server: "db:3306", user: "app", database: "shop" };
  const err = (errno: number, sqlMessage = `server says ${errno}`, code = "ER_X") => Object.assign(new Error(sqlMessage), { errno, sqlMessage, code });

  it.each([
    [1045, "auth-failed", /Wrong user name or password for app on db:3306/],
    [1049, "not-found", /"shop" doesn't exist/],
    [1142, "permission-denied", /permission/],
    [1062, "constraint-violation", /already exists/],
    [1452, "constraint-violation", /foreign key/],
    [1366, "invalid-input", /doesn't fit/],
    [1317, "cancelled", /cancelled/],
    [1792, "read-only", /read-only/],
    [2013, "unreachable", /lost/],
  ])("maps error %i to %s", (errno, code, message) => {
    expect(mapMysqlError(err(errno), ctx)).toMatchObject({ code, message: expect.stringMatching(message) });
  });

  it("names the empty column", () => {
    expect(mapMysqlError(err(1048, "Column 'email' cannot be null"), ctx)).toMatchObject({ message: '"email" can\'t be empty.' });
    expect(mapMysqlError(err(1364, "Field 'name' doesn't have a default value"), ctx)).toMatchObject({ message: '"name" can\'t be empty.' });
  });

  it("shows the server's message for query editor errors, and handles network errors", () => {
    expect(mapMysqlError(err(1064, "You have an error in your SQL syntax"), { ...ctx, operation: "query" })).toMatchObject({
      code: "query-failed",
      message: "You have an error in your SQL syntax",
    });
    expect(mapMysqlError(Object.assign(new Error("x"), { code: "ECONNREFUSED", errno: -4078 }), ctx)).toMatchObject({ code: "unreachable" });
    expect(mapMysqlError(Object.assign(new Error("x"), { code: "HANDSHAKE_NO_SSL_SUPPORT" }), ctx)).toMatchObject({ message: /SSL/ });
    expect(mapMysqlError(Object.assign(new Error("x"), { code: "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED" }), ctx)).toMatchObject({ code: "auth-failed", message: /Set SSL to "Required"/ });
  });
});

describe("SQL building", () => {
  it("quotes identifiers with backticks", () => {
    expect(ident("we`ird")).toBe("`we``ird`");
  });

  it("builds WHERE clauses with parameters only", () => {
    const values: unknown[] = [];
    const sql = whereClause(
      [
        { field: "id", op: "gt", value: 5 },
        { field: "name", op: "contains", value: "50%_off|\\" },
        { field: "x", op: "eq", value: null },
        { field: "y", op: "neq", value: 1 },
      ],
      values,
    );
    expect(sql).toBe(" WHERE `id` > ? AND LOWER(CAST(`name` AS CHAR)) LIKE LOWER(?) ESCAPE '|' AND `x` IS NULL AND NOT (`y` <=> ?)");
    expect(values).toEqual([5, "%50|%|_off||\\%", 1]);
  });

  it("orders by the sort, else the key, else every column", () => {
    expect(orderClause([{ field: "a", direction: "desc" }], ["id"], ["id", "a"])).toBe(" ORDER BY `a` DESC");
    expect(orderClause(undefined, ["id"], ["id", "a"])).toBe(" ORDER BY `id` ASC");
    expect(orderClause(undefined, [], ["x", "y"])).toBe(" ORDER BY `x` ASC, `y` ASC");
    const values: unknown[] = [];
    expect(keyCondition({ a: 1, b: null }, values)).toBe("`a` = ? AND `b` IS NULL");
  });
});

describe("values", () => {
  const fields: FieldInfo[] = [
    { name: "id", type: "int", nullable: false, isPrimaryKey: true },
    { name: "doc", type: "json", nullable: true, isPrimaryKey: false },
    { name: "raw", type: "varbinary(16)", nullable: true, isPrimaryKey: false },
    { name: "flag", type: "tinyint(1)", nullable: true, isPrimaryKey: false },
  ];

  it("sends objects as JSON, hex text as bytes and booleans as 1/0", () => {
    expect(prepareValue(fields, "doc", ["a", { b: 1 }])).toBe('["a",{"b":1}]');
    expect(prepareValue(fields, "raw", "\\x01ff")).toEqual(Buffer.from([1, 255]));
    expect(prepareValue(fields, "flag", true)).toBe(1);
    expect(prepareValue(fields, "id", null)).toBeNull();
  });

  it("returns binary as hex and BigInt as text", () => {
    expect(toJsonSafe({ b: Buffer.from([1, 255]), n: 10n, j: { a: [1] } })).toEqual({ b: "\\x01ff", n: "10", j: { a: [1] } });
  });

  it("builds and previews staged edits in apply order", () => {
    const info = { fields, columns: new Set(fields.map((f) => f.name)) };
    const statements = changeStatements("shop", "t", info, {
      inserts: [{ id: 3, doc: { q: "it's" } }, {}],
      updates: [{ key: { id: 1 }, changes: { flag: false } }],
      deletes: [{ id: 2 }],
    });
    expect(statements.map((s) => inlineSql(s.text, s.values))).toEqual([
      "DELETE FROM `shop`.`t` WHERE `id` = 2",
      "UPDATE `shop`.`t` SET `flag` = 0 WHERE `id` = 1",
      "INSERT INTO `shop`.`t` (`id`, `doc`) VALUES (3, '{\\\"q\\\":\\\"it\\'s\\\"}')",
      "INSERT INTO `shop`.`t` () VALUES ()",
    ]);
    expect(() => changeStatements("shop", "t", info, { updates: [{ key: { id: 1 }, changes: { nope: 1 } }] })).toThrow(/Unknown column/);
  });
});

describe("query results", () => {
  const field = (name: string, typeName: string) => ({ name, typeName, characterSet: 33 }) as never;

  it("reads one SELECT, keeping repeated column names apart", () => {
    const [result] = statementResults([[1, 2]], [field("a", "LONG"), field("a", "LONGLONG")]);
    expect(result).toEqual({
      fields: [
        { name: "a", type: "int", nullable: true, isPrimaryKey: false },
        { name: "a_2", type: "bigint", nullable: true, isPrimaryKey: false },
      ],
      records: [{ a: 1, a_2: 2 }],
    });
  });

  it("reads several statements, including ones that only change rows", () => {
    const results = statementResults(
      [{ affectedRows: 2, insertId: 0 }, [["x"]], { affectedRows: 0 }],
      [undefined, [field("v", "VAR_STRING")], undefined],
    );
    expect(results).toEqual([
      { fields: [], records: [], affected: 2 },
      { fields: [{ name: "v", type: "varchar", nullable: true, isPrimaryKey: false }], records: [{ v: "x" }] },
      { fields: [], records: [], affected: 0 },
    ]);
    expect(statementResults({ affectedRows: 3 }, undefined)).toEqual([{ fields: [], records: [], affected: 3 }]);
    expect(statementResults([], [field("a", "LONG")])).toEqual([{ fields: [{ name: "a", type: "int", nullable: true, isPrimaryKey: false }], records: [] }]);
  });

  it("names result types like MySQL does", () => {
    expect(typeName({ typeName: "BLOB", characterSet: 63 })).toBe("blob");
    expect(typeName({ typeName: "BLOB", characterSet: 33 })).toBe("text");
    expect(typeName({ typeName: "NEWDECIMAL" })).toBe("decimal");
    expect(typeName({ typeName: "BLOB", characterSet: 33, extendedFormat: "json" })).toBe("json");
  });
});

describe("isLocal", () => {
  const settings = (options: ConnectionConfig["options"]): ConnectionConfig => ({ id: "c", name: "c", engine: "mysql", options, readOnly: false });
  it.each([["{\"host\":\"127.0.0.1\"}",true],["{\"host\":\"10.0.0.4\"}",false]] as [string, boolean][])("%s is local: %s", (options, expected) => {
    expect(localityFactory.isLocal?.(settings(JSON.parse(options) as ConnectionConfig["options"]))).toBe(expected);
  });
});
