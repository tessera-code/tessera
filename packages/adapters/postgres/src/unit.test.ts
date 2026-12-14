import { describe, expect, it } from "vitest";
import type { ConnectionConfig } from "@tessera/core";
import { mapPgError, type ErrorContext } from "./errors.js";
import { parseSettings, poolConfig } from "./options.js";
import { ident, keyCondition, orderClause, Params, whereClause } from "./sql.js";
import { toJsonSafe } from "./values.js";
import { changeStatements, inlineSql, literal } from "./changes.js";
import localityFactory from "./index.js";

const config = (options: ConnectionConfig["options"]): ConnectionConfig => ({
  id: "00000000-0000-4000-8000-000000000000",
  name: "x",
  engine: "postgres",
  options,
  readOnly: false,
});

describe("settings", () => {
  it("fills in defaults, with SSL required for remote hosts only", () => {
    expect(parseSettings(config({ host: "localhost" }))).toEqual({
      host: "localhost",
      port: 5432,
      database: "postgres",
      user: "postgres",
      sslMode: "disable",
      readOnly: false,
    });
    expect(parseSettings(config({ host: "db.example.com" })).sslMode).toBe("require");
    expect(parseSettings(config({ host: "db.example.com", sslMode: "disable" })).sslMode).toBe("disable");
  });

  it("rejects missing hosts, bad ports and unknown SSL modes", () => {
    expect(() => parseSettings(config({}))).toThrow(/host/);
    expect(() => parseSettings(config({ host: "h", port: 70000 }))).toThrow(/port/);
    expect(() => parseSettings(config({ host: "h", sslMode: "prefer" }))).toThrow(/SSL mode/);
  });

  it("only verifies certificates in verify-full", () => {
    const base = parseSettings(config({ host: "h" }));
    expect(poolConfig({ ...base, sslMode: "disable" }, "pw", "db").ssl).toBe(false);
    expect(poolConfig({ ...base, sslMode: "require" }, "pw", "db").ssl).toEqual({ rejectUnauthorized: false });
    expect(poolConfig({ ...base, sslMode: "verify-full" }, "pw", "db").ssl).toEqual({ rejectUnauthorized: true });
  });

  it("connects to an SSH tunnel's local port, checking TLS against the server's own name", () => {
    const base = { ...parseSettings(config({ host: "db.example.com", port: 6543 })), via: { host: "127.0.0.1", port: 40001 } };
    expect(poolConfig({ ...base, sslMode: "disable" }, "pw", "db")).toMatchObject({ host: "127.0.0.1", port: 40001, ssl: false });
    const ssl = poolConfig({ ...base, sslMode: "verify-full" }, "pw", "db").ssl as import("node:tls").ConnectionOptions;
    expect(ssl).toMatchObject({ rejectUnauthorized: true, servername: "db.example.com" });
    const cert = (name: string) => ({ subject: { CN: name }, subjectaltname: `DNS:${name}` }) as unknown as import("node:tls").PeerCertificate;
    expect(ssl.checkServerIdentity!("127.0.0.1", cert("db.example.com"))).toBeUndefined();
    expect(ssl.checkServerIdentity!("127.0.0.1", cert("127.0.0.1"))).toBeInstanceOf(Error);
    // No SNI for an IP address.
    const ip = { ...parseSettings(config({ host: "10.0.0.5" })), via: { host: "127.0.0.1", port: 1 } };
    expect(poolConfig(ip, "pw", "db").ssl).not.toHaveProperty("servername");
  });

  it("starts read-only sessions for read-only connections", () => {
    const base = parseSettings(config({ host: "h" }));
    expect(poolConfig(base, "pw", "db").options).toBeUndefined();
    expect(poolConfig({ ...base, readOnly: true }, "pw", "db").options).toBe("-c default_transaction_read_only=on");
  });
});

describe("mapPgError", () => {
  const ctx: ErrorContext = { operation: "write", server: "db:5432", user: "app", database: "shop" };
  const pgError = (code: string, extra: object = {}) => Object.assign(new Error(`pg says ${code}`), { code, ...extra });

  it.each([
    ["28P01", "auth-failed", /Wrong user name or password for app on db:5432/],
    ["3D000", "not-found", /"shop" doesn't exist/],
    ["42501", "permission-denied", /permission/],
    ["23505", "constraint-violation", /already exists/],
    ["23503", "constraint-violation", /foreign key/],
    ["22P02", "invalid-input", /doesn't fit/],
    ["57014", "cancelled", /cancelled/],
    ["25006", "read-only", /read-only/],
    ["08006", "unreachable", /lost/],
    ["42601", "query-failed", /pg says 42601/],
  ])("maps SQLSTATE %s to %s", (code, expected, message) => {
    expect(mapPgError(pgError(code), ctx)).toMatchObject({ code: expected, message: expect.stringMatching(message) });
  });

  it("names the empty column for not-null violations", () => {
    expect(mapPgError(pgError("23502", { column: "email" }), ctx)).toMatchObject({ message: '"email" can\'t be empty.' });
  });

  it("shows the server's message for query editor errors", () => {
    const err = pgError("42601");
    err.message = 'syntax error at or near "SELEKT"';
    const mapped = mapPgError(err, { ...ctx, operation: "query" });
    expect(mapped).toMatchObject({ code: "query-failed", message: 'syntax error at or near "SELEKT"' });
    expect(mapped).toHaveProperty("detail", undefined);
    const hinted = Object.assign(pgError("42883"), { hint: "You might need to add explicit type casts." });
    expect(mapPgError(hinted, { ...ctx, operation: "query" })).toMatchObject({ detail: "You might need to add explicit type casts." });
  });

  it("handles network errors and pg's own errors", () => {
    expect(mapPgError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }), ctx)).toMatchObject({ code: "unreachable" });
    expect(mapPgError(new Error("Connection terminated due to connection timeout"), ctx)).toMatchObject({ code: "timeout" });
    expect(mapPgError(new Error("The server does not support SSL connections"), ctx)).toMatchObject({ code: "unreachable" });
    const unknown = new Error("something else");
    expect(mapPgError(unknown, ctx)).toBe(unknown);
  });
});

describe("SQL building", () => {
  it("quotes identifiers", () => {
    expect(ident('we"ird')).toBe('"we""ird"');
  });

  it("builds WHERE clauses with parameters only", () => {
    const params = new Params();
    const sql = whereClause(
      [
        { field: "id", op: "gt", value: 5 },
        { field: "name", op: "contains", value: "50%_off\\" },
        { field: "x", op: "eq", value: null },
        { field: "y", op: "neq", value: 1 },
      ],
      params,
    );
    expect(sql).toBe(` WHERE "id" > $1 AND "name"::text ILIKE $2 ESCAPE '\\' AND "x" IS NULL AND "y" IS DISTINCT FROM $3`);
    expect(params.values).toEqual([5, "%50\\%\\_off\\\\%", 1]);
  });

  it("orders by the requested sort, else the key, else the fallback", () => {
    expect(orderClause([{ field: "a", direction: "desc" }], ["id"], "ctid")).toBe(' ORDER BY "a" DESC');
    expect(orderClause(undefined, ["a", "b"], "ctid")).toBe(' ORDER BY "a" ASC, "b" ASC');
    expect(orderClause([], [], "ctid")).toBe(" ORDER BY ctid");
  });

  it("matches keys, including null parts", () => {
    const params = new Params();
    expect(keyCondition({ a: 1, b: null }, params)).toBe('"a" = $1 AND "b" IS NULL');
    expect(() => keyCondition({}, params)).toThrow(/empty/);
  });
});

describe("toJsonSafe", () => {
  it("converts values JSON can't hold", () => {
    expect(
      toJsonSafe({ d: new Date("2026-01-01T00:00:00.000Z"), b: Buffer.from([1, 255]), n: 10n, nested: [{ ok: true }] }),
    ).toEqual({ d: "2026-01-01T00:00:00.000Z", b: "\\x01ff", n: "10", nested: [{ ok: true }] });
  });
});

describe("change statements", () => {
  const info = {
    fields: [
      { name: "id", type: "integer", nullable: false, isPrimaryKey: true },
      { name: "name", type: "text", nullable: true, isPrimaryKey: false },
      { name: "doc", type: "jsonb", nullable: true, isPrimaryKey: false },
    ],
    columns: new Set(["id", "name", "doc"]),
  };

  it("builds deletes, then updates, then inserts, with parameters", () => {
    const statements = changeStatements("s", "t", info, {
      inserts: [{ id: 3, doc: ["a", 1] }, {}],
      updates: [{ key: { id: 1 }, changes: { name: "x" } }],
      deletes: [{ id: 2 }],
    });
    expect(statements.map((s) => [s.kind, s.text, s.values])).toEqual([
      ["delete", 'DELETE FROM "s"."t" WHERE "id" = $1', [2]],
      ["update", 'UPDATE "s"."t" SET "name" = $1 WHERE "id" = $2', ["x", 1]],
      ["insert", 'INSERT INTO "s"."t" ("id", "doc") VALUES ($1, $2)', [3, '["a",1]']],
      ["insert", 'INSERT INTO "s"."t" DEFAULT VALUES', []],
    ]);
    expect(statements[1]?.subject).toBe("the row with id = 1");
    expect(statements[3]?.subject).toBe("new row 2");
  });

  it("rejects unknown columns", () => {
    expect(() => changeStatements("s", "t", info, { updates: [{ key: { id: 1 }, changes: { nope: 1 } }] })).toThrow(/Unknown column "nope"/);
  });

  it("inlines values for previews, but not inside quoted names", () => {
    expect(inlineSql(`UPDATE "a$1" SET "x" = $1, "y" = $2, "z" = $10 WHERE "id" = $3`, ["it's", null, true, 4, 5, 6, 7, 8, 9, 10.5])).toBe(
      `UPDATE "a$1" SET "x" = 'it''s', "y" = NULL, "z" = 10.5 WHERE "id" = TRUE`,
    );
    expect(literal({ a: "'" })).toBe(`'{"a":"''"}'`);
  });
});

describe("isLocal", () => {
  const settings = (options: ConnectionConfig["options"]): ConnectionConfig => ({ id: "c", name: "c", engine: "postgres", options, readOnly: false });
  it.each([["{\"host\":\"localhost\"}",true],["{\"host\":\"127.0.0.1\",\"port\":5433}",true],["{\"host\":\"/var/run/postgresql\"}",true],["{\"host\":\"db.example.com\"}",false],["{}",false]] as [string, boolean][])("%s is local: %s", (options, expected) => {
    expect(localityFactory.isLocal?.(settings(JSON.parse(options) as ConnectionConfig["options"]))).toBe(expected);
  });
});
