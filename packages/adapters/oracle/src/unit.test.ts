import { describe, expect, it } from "vitest";
import type { ConnectionConfig, FieldInfo } from "@tessera/core";
import { cleanMessage, mapOracleError } from "./errors.js";
import { parseSettings, tunnelConnectString, tunnelTarget } from "./options.js";
import { changeStatements, ident, inlineSql, insertStatement, orderClause, Params, prepareValue, whereClause, type ColumnsInfo } from "./sql.js";
import { columnType, exactSelect, numberValue, toJsonSafe } from "./values.js";
import localityFactory from "./index.js";

const config = (options: ConnectionConfig["options"], readOnly = false): ConnectionConfig => ({
  id: "00000000-0000-4000-8000-000000000001",
  name: "Test",
  engine: "oracle",
  options,
  readOnly,
});

const field = (name: string, type: string, isPrimaryKey = false): FieldInfo => ({ name, type, nullable: !isPrimaryKey, isPrimaryKey });

describe("settings", () => {
  it("builds an Easy Connect string from host, port and service", () => {
    expect(parseSettings(config({ host: "db.example.com", serviceName: "FREEPDB1", user: "app" }))).toMatchObject({
      connectString: "db.example.com:1521/FREEPDB1",
      display: "db.example.com:1521/FREEPDB1",
      user: "app",
    });
    expect(parseSettings(config({ host: "::1", port: 2484, serviceName: "x", sslMode: "verify-full" })).connectString).toBe("tcps://[::1]:2484/x");
  });

  it("uses a connect string as given, but never with a password in it", () => {
    expect(parseSettings(config({ host: "ignored", connectString: "mydb_high" })).connectString).toBe("mydb_high");
    expect(() => parseSettings(config({ connectString: "tcps://u:secret@h:1522/s" }))).toThrow(/password/);
    expect(() => parseSettings(config({ connectString: "(DESCRIPTION=(PASSWORD=x))" }))).toThrow(/password/);
  });

  it("goes through an SSH tunnel from host, port and service only", () => {
    const fields = config({ host: "db.example.com", port: 1522, serviceName: "FREEPDB1" });
    expect(tunnelTarget(fields)).toEqual({ host: "db.example.com", port: 1522 });
    expect(tunnelConnectString(parseSettings(fields), { host: "127.0.0.1", port: 40003 })).toBe("127.0.0.1:40003/FREEPDB1");
    expect(() => tunnelTarget(config({ connectString: "mydb_high" }))).toThrow(/connect string/);
    expect(() => tunnelTarget(config({ host: "h", sslMode: "verify-full" }))).toThrow(/TCPS/);
  });

  it("rejects missing hosts, bad ports and unknown choices", () => {
    expect(() => parseSettings(config({}))).toThrow(/host/);
    expect(() => parseSettings(config({ host: "h", port: 70000 }))).toThrow(/Port/);
    expect(() => parseSettings(config({ host: "h", privilege: "SYSKM" }))).toThrow(/role/);
  });
});

describe("values", () => {
  it("keeps NUMBER values exact", () => {
    expect(numberValue("42")).toBe(42);
    expect(numberValue("-.5")).toBe(-0.5);
    expect(numberValue("9007199254740993")).toBe("9007199254740993");
    expect(numberValue("12345678901234567890.1234")).toBe("12345678901234567890.1234");
    expect(numberValue("123456789012.345")).toBe(123456789012.345);
    expect(numberValue(".1234567890123456")).toBe("0.1234567890123456");
    expect(toJsonSafe("7", "NUMBER")).toBe(7);
    expect(toJsonSafe("7", "VARCHAR2")).toBe("7");
  });

  it("writes dates, binary and vectors out as plain data", () => {
    expect(toJsonSafe(new Date(2026, 11, 1, 10, 15, 30), "DATE")).toBe("2026-12-01 10:15:30");
    expect(toJsonSafe(new Date(2026, 11, 1, 10, 15, 30, 123), "TIMESTAMP")).toBe("2026-12-01 10:15:30.123");
    expect(toJsonSafe(new Date(Date.UTC(2026, 11, 1, 8, 15, 30, 123)), "TIMESTAMP WITH TIME ZONE")).toBe("2026-12-01 08:15:30.123 +00:00");
    expect(toJsonSafe(Buffer.from([1, 2, 255]), "RAW")).toBe("\\x0102ff");
    expect(toJsonSafe(new Float32Array([1, 2.5]), "VECTOR")).toEqual([1, 2.5]);
    expect(toJsonSafe(Number.POSITIVE_INFINITY, "BINARY_DOUBLE")).toBe("Infinity");
  });

  it("names types as Oracle writes them, and selects dates exactly", () => {
    expect(columnType({ name: "VARCHAR2", length: 100, charUsed: "B", precision: null, scale: null })).toBe("VARCHAR2(100 BYTE)");
    expect(columnType({ name: "VARCHAR2", length: 100, charUsed: "C", precision: null, scale: null })).toBe("VARCHAR2(100)");
    expect(columnType({ name: "NUMBER", length: 22, charUsed: null, precision: 10, scale: 2 })).toBe("NUMBER(10,2)");
    expect(columnType({ name: "NUMBER", length: 22, charUsed: null, precision: 10, scale: 0 })).toBe("NUMBER(10)");
    expect(columnType({ name: "NUMBER", length: 22, charUsed: null, precision: null, scale: 0 })).toBe("INTEGER");
    expect(columnType({ name: "NUMBER", length: 22, charUsed: null, precision: null, scale: null })).toBe("NUMBER");
    expect(exactSelect("DATE")).toBe("TO_CHAR({col}, 'YYYY-MM-DD HH24:MI:SS')");
    expect(exactSelect("TIMESTAMP(3)")).toBe("TO_CHAR({col}, 'YYYY-MM-DD HH24:MI:SS.FF3')");
    expect(exactSelect("TIMESTAMP(0)")).toBe("TO_CHAR({col}, 'YYYY-MM-DD HH24:MI:SS')");
    expect(exactSelect("TIMESTAMP(6) WITH TIME ZONE")).toBe("TO_CHAR({col}, 'YYYY-MM-DD HH24:MI:SS.FF6 TZH:TZM')");
    expect(exactSelect("TIMESTAMP(6) WITH LOCAL TIME ZONE")).toBe("TO_CHAR({col}, 'YYYY-MM-DD HH24:MI:SS.FF6')");
    expect(exactSelect("VARCHAR2")).toBeUndefined();
  });
});

describe("SQL", () => {
  const info: ColumnsInfo = {
    fields: [field("ROWID", "ROWID", true), field("name", "VARCHAR2(20)"), field("data", "BLOB"), field("flag", "NUMBER(1)")],
    columns: new Set(["ROWID", "name", "data", "flag"]),
    rowid: "ROWID",
  };

  it("quotes names, refusing double quotes", () => {
    expect(ident("Order Items")).toBe('"Order Items"');
    expect(() => ident('a"b')).toThrow(/double quotes/);
  });

  it("builds filters and paging order, using ROWID for tables without a key", () => {
    const params = new Params();
    expect(whereClause([{ field: "name", op: "contains", value: "50%_x" }, { field: "ROWID", op: "eq", value: "AAAx" }], info, params)).toBe(
      ` WHERE LOWER("name") LIKE LOWER(:p0) ESCAPE '\\' AND ROWID = :p1`,
    );
    expect(params.values).toEqual(["%50\\%\\_x%", "AAAx"]);
    expect(orderClause([{ field: "name", direction: "desc" }], ["ROWID"], info)).toBe(' ORDER BY "name" DESC, ROWID ASC');
    expect(orderClause(undefined, [], { ...info, rowid: undefined as never })).toBe(' ORDER BY "ROWID" ASC, "name" ASC, "flag" ASC');
  });

  it("converts values for binds", () => {
    expect(prepareValue(info.fields, "data", "\\x0aff")).toEqual(Buffer.from([10, 255]));
    expect(prepareValue(info.fields, "flag", true)).toBe(1);
    expect(prepareValue(info.fields, "name", { a: 1 })).toBe('{"a":1}');
  });

  it("writes changes without touching the rowid, and previews them as SQL", () => {
    expect(insertStatement('"S"."T"', info, { ROWID: "AAAx", name: "a" })).toEqual({ text: 'INSERT INTO "S"."T" ("name") VALUES (:p0)', values: ["a"] });
    expect(insertStatement('"S"."T"', info, {}).text).toBe('INSERT INTO "S"."T" ("name") VALUES (DEFAULT)');
    const list = changeStatements('"S"."T"', info, { deletes: [{ ROWID: "AAAx" }], updates: [{ key: { ROWID: "AAAy" }, changes: { name: "it's :p1" } }] });
    expect(list.map((st) => inlineSql(st.text, st.values))).toEqual([`DELETE FROM "S"."T" WHERE ROWID = 'AAAx'`, `UPDATE "S"."T" SET "name" = 'it''s :p1' WHERE ROWID = 'AAAy'`]);
  });
});

describe("errors", () => {
  const ctx = { operation: "write" as const, server: "h:1521/s", user: "app" };
  const oracleError = (code: string, message: string) => Object.assign(new Error(message), { code, errorNum: code.startsWith("ORA-") ? Number(code.slice(4)) : undefined });

  it("maps Oracle and driver errors to codes a user can act on", () => {
    expect(mapOracleError(oracleError("ORA-01017", "ORA-01017: invalid credential or not authorized; logon denied"), ctx)).toMatchObject({ code: "auth-failed" });
    expect(mapOracleError(oracleError("NJS-503", "NJS-503: connection to host h port 1 could not be established. (CONNECTION_ID=x)\nError: connect ECONNREFUSED"), ctx)).toMatchObject({
      code: "unreachable",
    });
    expect(mapOracleError(oracleError("NJS-518", "NJS-518: cannot connect …"), ctx)).toMatchObject({ code: "not-found", message: /service name/ });
    expect(mapOracleError(oracleError("ORA-01013", "ORA-01013: user requested cancel"), ctx)).toMatchObject({ code: "cancelled" });
    expect(mapOracleError(oracleError("ORA-00001", "ORA-00001: unique constraint (APP.PK) violated"), ctx)).toMatchObject({ code: "constraint-violation" });
    expect(mapOracleError(oracleError("ORA-01400", 'ORA-01400: cannot insert NULL into ("APP"."T"."name")'), ctx)).toMatchObject({ message: '"name" can\'t be empty.' });
    expect(mapOracleError(oracleError("ORA-00942", "ORA-00942: table or view does not exist"), { ...ctx, operation: "query" })).toMatchObject({ code: "query-failed" });
  });

  it("drops oracledb's help links and connection IDs from messages", () => {
    expect(cleanMessage("ORA-00942: table or view \"X\" does not exist\nHelp: https://docs.oracle.com/error-help/db/ora-00942/")).toBe('ORA-00942: table or view "X" does not exist');
    expect(cleanMessage("NJS-510: timed out. (CONNECTION_ID=abc==)")).toBe("NJS-510: timed out.");
  });
});

describe("isLocal", () => {
  const settings = (options: ConnectionConfig["options"]): ConnectionConfig => ({ id: "c", name: "c", engine: "oracle", options, readOnly: false });
  it.each([["{\"host\":\"localhost\",\"serviceName\":\"FREEPDB1\"}",true],["{\"connectString\":\"localhost:1521/FREEPDB1\"}",true],["{\"connectString\":\"tcps://db.example.com:2484/svc\"}",false],["{\"connectString\":\"(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=127.0.0.1)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=X)))\"}",true],["{\"connectString\":\"(DESCRIPTION=(ADDRESS_LIST=(ADDRESS=(HOST=localhost))(ADDRESS=(HOST=db2.example.com))))\"}",false],["{\"connectString\":\"MYALIAS\"}",false]] as [string, boolean][])("%s is local: %s", (options, expected) => {
    expect(localityFactory.isLocal?.(settings(JSON.parse(options) as ConnectionConfig["options"]))).toBe(expected);
  });
});
