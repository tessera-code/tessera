import { describe, expect, it } from "vitest";
import type { ConnectionConfig, FieldInfo } from "@tessera/core";
import { mapMssqlError, type ErrorContext } from "./errors.js";
import { parseSettings, poolConfig, tunnelTarget } from "./options.js";
import { changeStatements, ident, inlineSql, orderClause, Params, prepareValue, whereClause } from "./sql.js";
import { columnType, exactSelect, toJsonSafe } from "./values.js";
import localityFactory from "./index.js";

const config = (options: ConnectionConfig["options"], readOnly = false): ConnectionConfig => ({
  id: "00000000-0000-4000-8000-000000000000",
  name: "x",
  engine: "mssql",
  options,
  readOnly,
});

describe("settings", () => {
  it("encrypts by default, verifying certificates except on this computer", () => {
    expect(parseSettings(config({ host: "localhost" }))).toMatchObject({ port: 1433, auth: "sql", sslMode: "require" });
    expect(parseSettings(config({ host: "db.example.com" }))).toMatchObject({ sslMode: "verify-full" });
    const pool = poolConfig(parseSettings(config({ host: "localhost", user: "sa", database: "shop" })), "pw", { max: 4, requestTimeout: 60_000 });
    expect(pool).toMatchObject({ server: "localhost", port: 1433, database: "shop", user: "sa", password: "pw", options: { encrypt: true, trustServerCertificate: true } });
    expect(poolConfig(parseSettings(config({ host: "h", sslMode: "disable" })), undefined, { max: 1, requestTimeout: 0 }).options).toMatchObject({ encrypt: false });
    expect(() => parseSettings(config({}))).toThrow(/host/);
  });

  it("goes through an SSH tunnel by port, keeping the server's name for TLS", () => {
    const settings = { ...parseSettings(config({ host: "sql.example.com", port: 14330 })), via: { host: "127.0.0.1", port: 40002 } };
    expect(poolConfig(settings, "pw", { max: 1, requestTimeout: 0 })).toMatchObject({ server: "127.0.0.1", port: 40002, options: { serverName: "sql.example.com", encrypt: true } });
    expect(tunnelTarget(config({ host: "sql.example.com", port: 14330 }))).toEqual({ host: "sql.example.com", port: 14330 });
    expect(() => tunnelTarget(config({ host: "h", instance: "SQLEXPRESS" }))).toThrow(/named instance/);
    expect(poolConfig(parseSettings(config({ host: "h" })), "pw", { max: 1, requestTimeout: 0 }).options).not.toHaveProperty("serverName");
  });

  it("supports named instances, Windows accounts and Microsoft Entra ID", () => {
    expect(poolConfig(parseSettings(config({ host: "h", instance: "SQLEXPRESS" })), "pw", { max: 1, requestTimeout: 0 })).toMatchObject({
      options: { instanceName: "SQLEXPRESS" },
    });
    expect(poolConfig(parseSettings(config({ host: "h", auth: "ntlm", user: "CORP\\kim" })), "pw", { max: 1, requestTimeout: 0 }).authentication).toEqual({
      type: "ntlm",
      options: { domain: "CORP", userName: "kim", password: "pw" },
    });
    expect(poolConfig(parseSettings(config({ host: "h", auth: "entra-service-principal", user: "client", tenantId: "tenant" })), "secret", { max: 1, requestTimeout: 0 }).authentication).toEqual({
      type: "azure-active-directory-service-principal-secret",
      options: { clientId: "client", clientSecret: "secret", tenantId: "tenant" },
    });
    expect(() => parseSettings(config({ host: "h", auth: "entra-service-principal", user: "client" }))).toThrow(/tenant/);
  });
});

describe("mapMssqlError", () => {
  const ctx: ErrorContext = { operation: "write", server: "db:1433", user: "app", database: "shop" };
  const request = (number: number, message = `server says ${number}`) => Object.assign(new Error(message), { name: "RequestError", code: "EREQUEST", number });

  it.each([
    [2627, "constraint-violation", /already exists/],
    [547, "constraint-violation", /foreign key/],
    [544, "invalid-input", /IDENTITY/],
    [8152, "invalid-input", /doesn't fit/],
    [229, "permission-denied", /permission/],
    [208, "not-found", /server says/],
  ])("maps error %i to %s", (number, code, message) => {
    expect(mapMssqlError(request(number), ctx)).toMatchObject({ code, message: expect.stringMatching(message) });
  });

  it("reads the real error behind 'the statement has been terminated', and names empty columns", () => {
    const err = Object.assign(request(3621, "The statement has been terminated."), { precedingErrors: [request(515, "Cannot insert the value NULL into column 'email', table 'shop.dbo.people'")] });
    expect(mapMssqlError(err, ctx)).toMatchObject({ code: "constraint-violation", message: '"email" can\'t be empty.' });
  });

  it("explains sign-in and connection failures, and cancellation", () => {
    expect(mapMssqlError(Object.assign(new Error("Login failed for user 'app'."), { code: "ELOGIN" }), ctx)).toMatchObject({ code: "auth-failed" });
    expect(mapMssqlError(Object.assign(new Error("Login failed: Cannot open database"), { code: "ELOGIN" }), ctx)).toMatchObject({ code: "not-found" });
    expect(mapMssqlError(Object.assign(new Error("Failed to connect"), { code: "ESOCKET", originalError: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) }), ctx)).toMatchObject({
      code: "unreachable",
    });
    expect(mapMssqlError(Object.assign(new Error("Canceled."), { code: "ECANCEL" }), ctx)).toMatchObject({ code: "cancelled" });
    expect(mapMssqlError(request(102, "Incorrect syntax near 'SELEKT'."), { ...ctx, operation: "query" })).toMatchObject({ code: "query-failed", message: "Incorrect syntax near 'SELEKT'." });
  });
});

describe("SQL building", () => {
  const fields: FieldInfo[] = [
    { name: "id", type: "int", nullable: false, isPrimaryKey: true },
    { name: "price", type: "decimal(10,2)", nullable: true, isPrimaryKey: false },
    { name: "raw", type: "varbinary(max)", nullable: true, isPrimaryKey: false },
    { name: "notes", type: "ntext", nullable: true, isPrimaryKey: false },
  ];

  it("quotes names with brackets", () => {
    expect(ident("we]ird")).toBe("[we]]ird]");
  });

  it("builds WHERE clauses with parameters only", () => {
    const params = new Params();
    expect(
      whereClause(
        [
          { field: "id", op: "gt", value: 5 },
          { field: "notes", op: "contains", value: "50%_[off]|" },
          { field: "price", op: "neq", value: 1.5 },
          { field: "raw", op: "isNull" },
        ],
        fields,
        params,
      ),
    ).toBe(" WHERE [id] > @p0 AND LOWER(CAST([notes] AS nvarchar(max))) LIKE LOWER(@p1) ESCAPE '|' AND ([price] <> @p2 OR [price] IS NULL) AND [raw] IS NULL");
    expect(params.values).toEqual([5, "%50|%|_|[off]||%", "1.5"]);
  });

  it("always orders (OFFSET needs it), skipping types SQL Server can't sort", () => {
    expect(orderClause([{ field: "price", direction: "desc" }], ["id"], fields)).toBe(" ORDER BY [price] DESC, [id] ASC");
    expect(orderClause(undefined, [], fields)).toBe(" ORDER BY [id] ASC, [price] ASC, [raw] ASC");
    expect(orderClause(undefined, [], [fields[3]!])).toBe(" ORDER BY (SELECT NULL)");
  });

  it("sends decimals as text, hex as bytes and objects as JSON", () => {
    expect(prepareValue(fields, "price", 12.3)).toBe("12.3");
    expect(prepareValue(fields, "raw", "\\x01ff")).toEqual(Buffer.from([1, 255]));
    expect(prepareValue(fields, "notes", { a: 1 })).toBe('{"a":1}');
    expect(prepareValue(fields, "id", undefined)).toBeNull();
  });

  it("builds and previews staged edits in apply order", () => {
    const info = { fields, columns: new Set(fields.map((f) => f.name)) };
    const statements = changeStatements("[shop].[dbo].[t]", info, {
      inserts: [{ id: 3, notes: "it's @p1", raw: "\\x00" }, {}],
      updates: [{ key: { id: 1 }, changes: { price: 9.5 } }],
      deletes: [{ id: 2 }],
    });
    expect(statements.map((s) => inlineSql(s.text, s.values))).toEqual([
      "DELETE FROM [shop].[dbo].[t] WHERE [id] = 2",
      "UPDATE [shop].[dbo].[t] SET [price] = N'9.5' WHERE [id] = 1",
      "INSERT INTO [shop].[dbo].[t] ([id], [raw], [notes]) VALUES (3, 0x00, N'it''s @p1')",
      "INSERT INTO [shop].[dbo].[t] DEFAULT VALUES",
    ]);
  });
});

describe("values", () => {
  it("writes dates the way SQL Server shows them, binary as hex and big integers as text", () => {
    const d = new Date(Date.UTC(2026, 11, 1, 10, 15, 30, 123));
    expect(toJsonSafe(d, "datetime2")).toBe("2026-12-01 10:15:30.123");
    expect(toJsonSafe(d, "date")).toBe("2026-12-01");
    expect(toJsonSafe(d, "time")).toBe("10:15:30.123");
    expect(toJsonSafe(d, "datetimeoffset")).toBe("2026-12-01T10:15:30.123Z");
    expect(toJsonSafe(Buffer.from([1, 255]), "varbinary")).toBe("\\x01ff");
    expect(toJsonSafe("9007199254740993", "bigint")).toBe("9007199254740993");
    expect(toJsonSafe("42", "bigint")).toBe(42);
    expect(toJsonSafe("42", "nvarchar")).toBe("42");
  });

  it("names column types, and selects dates and long decimals exactly", () => {
    expect(columnType({ name: "nvarchar", maxLength: 200, precision: 0, scale: 0 })).toBe("nvarchar(100)");
    expect(columnType({ name: "varbinary", maxLength: -1, precision: 0, scale: 0 })).toBe("varbinary(max)");
    expect(columnType({ name: "decimal", maxLength: 9, precision: 10, scale: 2 })).toBe("decimal(10,2)");
    expect(columnType({ name: "datetime2", maxLength: 8, precision: 27, scale: 7 })).toBe("datetime2");
    expect(columnType({ name: "datetime2", maxLength: 7, precision: 23, scale: 3 })).toBe("datetime2(3)");
    expect(exactSelect({ name: "datetime2", maxLength: 8, precision: 27, scale: 7 })).toMatch(/CONVERT\(varchar\(27\), \{col\}, 121\)/);
    expect(exactSelect({ name: "decimal", maxLength: 17, precision: 38, scale: 4 })).toMatch(/varchar\(50\)/);
    expect(exactSelect({ name: "decimal", maxLength: 9, precision: 10, scale: 2 })).toBeUndefined();
    expect(exactSelect({ name: "int", maxLength: 4, precision: 10, scale: 0 })).toBeUndefined();
  });
});

describe("isLocal", () => {
  const settings = (options: ConnectionConfig["options"]): ConnectionConfig => ({ id: "c", name: "c", engine: "mssql", options, readOnly: false });
  it.each([["{\"host\":\"localhost\",\"instance\":\"SQLEXPRESS\"}",true],["{\"host\":\"sql.example.com\"}",false]] as [string, boolean][])("%s is local: %s", (options, expected) => {
    expect(localityFactory.isLocal?.(settings(JSON.parse(options) as ConnectionConfig["options"]))).toBe(expected);
  });
});
