import { describe, expect, it, vi } from "vitest";
import memoryAdapter, { MemoryAdapter } from "@tessera/adapter-memory";
import { analyzeSql, TesseraError, type ConnectionConfig, type ObjectRef } from "@tessera/core";
import { AdapterRegistry } from "../adapters/registry";
import { Entitlements } from "../licence/entitlements";
import { checkQuery, SessionManager, type ConnectionLookup } from "./session-manager";

const ID = "6f1c2c7e-8d1b-4f6a-9b0e-2a7c1d3e4f5a";
const customers: ObjectRef = { path: ["demo", "customers"], kind: "table" };

function config(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return { id: ID, name: "Dev", engine: "memory", options: {}, readOnly: false, ...overrides };
}

function setup({ saved = config(), secret, connectTimeoutMs }: { saved?: ConnectionConfig; secret?: string; connectTimeoutMs?: number } = {}) {
  const lookup: ConnectionLookup = {
    getConnectionWithSecret: vi.fn(async (id: string) => {
      if (id !== saved.id) throw new TesseraError("not-found", "That connection no longer exists.");
      return secret === undefined ? { config: saved } : { config: saved, secret };
    }),
  };
  const registry = new AdapterRegistry().register(memoryAdapter);
  const sessions = new SessionManager({ registry, connections: lookup, ...(connectTimeoutMs ? { connectTimeoutMs } : {}) });
  return { sessions, lookup, registry };
}

describe("SessionManager", () => {
  it("refuses paid features on a remote database without a licence, before touching it", async () => {
    const lookup: ConnectionLookup = { getConnectionWithSecret: async () => ({ config: config() }) };
    const registry = new AdapterRegistry().register(memoryAdapter);
    const remote = () => ({ isLocal: () => false });
    const make = (licensed: boolean) =>
      new SessionManager({ registry, connections: lookup, entitlements: new Entitlements({ isLicensed: () => licensed }, remote, true) });
    const demo: ObjectRef = { path: ["demo"], kind: "database" };

    const locked = make(false);
    await expect(locked.createTable(ID, demo, "t", [])).rejects.toMatchObject({ code: "licence-required", message: expect.stringMatching(/^Creating tables on remote/) });
    await expect(locked.compareSchemas({ connectionId: ID, schema: demo }, { connectionId: ID, schema: demo })).rejects.toMatchObject({ code: "licence-required" });
    expect(locked.isOpen(ID)).toBe(false);

    await expect(make(true).requirePaid(ID, "Schema compare")).resolves.toBeUndefined();
  });

  it("opens a session and routes calls to its adapter", async () => {
    const { sessions } = setup();
    const info = await sessions.open(ID);
    expect(info).toMatchObject({ connectionId: ID, engine: "memory", readOnly: false });
    expect(info.capabilities.model).toBe("relational");

    expect((await sessions.listNamespaces(ID)).map((n) => n.path)).toEqual([["demo"]]);
    expect((await sessions.read(ID, customers, { limit: 3 })).records).toHaveLength(3);
    expect(await sessions.insert(ID, customers, [{ id: 500, name: "x", created_at: "2026-01-01" }])).toEqual({ affected: 1 });
  });

  it("opens each connection once, even when asked concurrently", async () => {
    const { sessions, lookup } = setup();
    const connect = vi.spyOn(MemoryAdapter.prototype, "connect");
    await Promise.all([sessions.open(ID), sessions.open(ID), sessions.open(ID)]);
    await sessions.open(ID);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(lookup.getConnectionWithSecret).toHaveBeenCalledTimes(1);
    connect.mockRestore();
  });

  it("passes the stored password to the adapter", async () => {
    const saved = config({ options: { requirePassword: true } });
    await expect(setup({ saved, secret: "wrong" }).sessions.open(ID)).rejects.toMatchObject({ code: "auth-failed" });
    await expect(setup({ saved, secret: "memory" }).sessions.open(ID)).resolves.toMatchObject({ connectionId: ID });
  });

  it("uses a password given at connect time instead of the saved one", async () => {
    const saved = config({ options: { requirePassword: true } });
    await expect(setup({ saved }).sessions.open(ID)).rejects.toMatchObject({ code: "auth-failed" });
    await expect(setup({ saved }).sessions.open(ID, "memory")).resolves.toMatchObject({ connectionId: ID });
    await expect(setup({ saved, secret: "memory" }).sessions.open(ID, "wrong")).rejects.toMatchObject({ code: "auth-failed" });
  });

  it("fails calls on a connection that isn't open", async () => {
    const { sessions } = setup();
    await expect(sessions.ping(ID)).rejects.toMatchObject({ code: "not-connected" });
  });

  it("reports unknown connections and engines without a registered adapter", async () => {
    await expect(setup().sessions.open("00000000-0000-4000-8000-000000000000")).rejects.toMatchObject({ code: "not-found" });
    await expect(setup({ saved: config({ engine: "oracle" }) }).sessions.open(ID)).rejects.toMatchObject({ code: "unsupported" });
  });

  it("refuses writes on read-only connections", async () => {
    const { sessions } = setup({ saved: config({ readOnly: true }) });
    await sessions.open(ID);
    await expect(sessions.insert(ID, customers, [{ id: 501 }])).rejects.toMatchObject({ code: "read-only" });
    await expect(sessions.update(ID, customers, { id: 1 }, { name: "x" })).rejects.toMatchObject({ code: "read-only" });
    await expect(sessions.delete(ID, customers, [{ id: 1 }])).rejects.toMatchObject({ code: "read-only" });
    expect((await sessions.read(ID, customers, { limit: 1 })).records).toHaveLength(1);
  });

  it("compares two schemas with the target's adapter, even on a read-only connection", async () => {
    const demo: ObjectRef = { path: ["demo"], kind: "database" };
    const { sessions } = setup({ saved: config({ readOnly: true }) });
    await sessions.open(ID);
    await expect(sessions.compareSchemas({ connectionId: ID, schema: demo }, { connectionId: ID, schema: demo })).rejects.toMatchObject({ code: "unsupported" });

    // The in-memory engine has no schema compare: lend it one for this test.
    const table = (columns: string[]) => ({ name: "t", columns: columns.map((name) => ({ name, type: "text", nullable: true })), constraints: [], indexes: [] });
    const methods = {
      readSchema: vi.fn(async (schema: ObjectRef) => ({ tables: [table(schema.path[0] === "demo" ? ["a", "b"] : ["a"])], views: [] })),
      objectDdl: vi.fn(() => "ddl"),
      migrationScript: vi.fn(() => ({ statements: ["BEGIN;", "ALTER TABLE t ADD COLUMN b text;", "COMMIT;"], warnings: [] })),
    };
    Object.assign(MemoryAdapter.prototype, methods);
    try {
      const other: ObjectRef = { path: ["other"], kind: "database" };
      const result = await sessions.compareSchemas({ connectionId: ID, schema: demo }, { connectionId: ID, schema: other });
      expect(result.objects).toMatchObject([{ kind: "table", name: "t", status: "changed", summary: "1 column added" }]);
      expect(result.statements).toBe(1);
      expect(result.script).toContain('-- Makes other on "Dev" match demo on "Dev".');
      expect(methods.migrationScript).toHaveBeenCalledWith(expect.objectContaining({ tables: [expect.objectContaining({ status: "changed" })] }), other);
      await expect(
        sessions.compareSchemas({ connectionId: ID, schema: demo }, { connectionId: "00000000-0000-4000-8000-000000000000", schema: demo }),
      ).rejects.toMatchObject({ code: "not-connected" });
    } finally {
      for (const name of Object.keys(methods)) delete (MemoryAdapter.prototype as unknown as Record<string, unknown>)[name];
    }
  });

  it("cancels a running query by request id", async () => {
    const { sessions } = setup();
    await sessions.open(ID);
    const requestId = crypto.randomUUID();
    const running = sessions.runQuery(ID, "SLEEP 10000", requestId);
    sessions.cancel(requestId);
    await expect(running).rejects.toMatchObject({ code: "cancelled" });
    sessions.cancel(requestId); // finished ids are ignored
  });

  it("settles a cancelled call even if the adapter ignores the signal", async () => {
    const { sessions } = setup();
    await sessions.open(ID);
    const slow = vi.spyOn(MemoryAdapter.prototype, "runQuery").mockImplementation(() => new Promise(() => undefined));
    const requestId = crypto.randomUUID();
    const running = sessions.runQuery(ID, "anything", requestId);
    sessions.cancel(requestId);
    await expect(running).rejects.toMatchObject({ code: "cancelled" });
    slow.mockRestore();
  });

  it("rejects a request id that is already running", async () => {
    const { sessions } = setup();
    await sessions.open(ID);
    const requestId = crypto.randomUUID();
    const running = sessions.runQuery(ID, "SLEEP 10000", requestId);
    await expect(sessions.runQuery(ID, "SLEEP 1", requestId)).rejects.toMatchObject({ code: "invalid-input" });
    sessions.cancel(requestId);
    await expect(running).rejects.toMatchObject({ code: "cancelled" });
  });

  it("closing a session cancels its running calls and disconnects", async () => {
    const { sessions } = setup();
    await sessions.open(ID);
    const disconnect = vi.spyOn(MemoryAdapter.prototype, "disconnect");
    const running = sessions.runQuery(ID, "SLEEP 10000", crypto.randomUUID());
    await sessions.close(ID);
    await expect(running).rejects.toMatchObject({ code: "cancelled" });
    expect(disconnect).toHaveBeenCalled();
    expect(sessions.isOpen(ID)).toBe(false);
    disconnect.mockRestore();
  });

  it("closeAll disconnects every session", async () => {
    const { sessions } = setup();
    await sessions.open(ID);
    await sessions.closeAll();
    expect(sessions.isOpen(ID)).toBe(false);
  });

  it("times out a slow connect and cleans up", async () => {
    const { sessions } = setup({ saved: config({ options: { connectDelayMs: 1000 } }), connectTimeoutMs: 50 });
    const disconnect = vi.spyOn(MemoryAdapter.prototype, "disconnect");
    await expect(sessions.open(ID)).rejects.toMatchObject({ code: "timeout" });
    expect(disconnect).toHaveBeenCalled();
    expect(sessions.isOpen(ID)).toBe(false);
    disconnect.mockRestore();
  });

  it("turns network errors from adapters into readable errors", async () => {
    const { sessions } = setup({ saved: config({ options: { host: "db.local", port: 5432 } }) });
    const refused = vi
      .spyOn(MemoryAdapter.prototype, "connect")
      .mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), { code: "ECONNREFUSED" }));
    await expect(sessions.open(ID)).rejects.toMatchObject({ code: "unreachable", message: expect.stringContaining("db.local:5432") });
    refused.mockRestore();
  });

  it("tests unsaved settings without keeping a session", async () => {
    const { sessions } = setup();
    const result = await sessions.test(config());
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(sessions.isOpen(ID)).toBe(false);
    await expect(sessions.test(config({ options: { requirePassword: true } }), "nope")).rejects.toMatchObject({
      code: "auth-failed",
    });
  });
});

describe("SessionManager.applyChanges", () => {
  it("applies change by change without transactions, reporting each failure", async () => {
    const { sessions } = setup();
    await sessions.open(ID);
    expect(await sessions.previewChanges(ID, customers, { deletes: [{ id: 1 }] })).toBeNull();
    const result = await sessions.applyChanges(ID, customers, {
      deletes: [{ id: 2 }, { id: 99_999 }],
      updates: [{ key: { id: 3 }, changes: { name: "Renamed" } }],
      inserts: [{ id: 4, name: "duplicate", created_at: "2026-01-01" }, { id: 600, name: "new", created_at: "2026-01-01" }],
    });
    expect(result).toMatchObject({ deleted: 1, updated: 1, inserted: 1, transactional: false });
    expect(result.failures.map((f) => [f.kind, f.index, f.error.code])).toEqual([
      ["delete", 1, "not-found"],
      ["insert", 0, "constraint-violation"],
    ]);
    const ids = (await sessions.read(ID, customers, { limit: 1000 })).records.map((r) => r["id"]);
    expect(ids).not.toContain(2);
    expect(ids).toContain(600);
  });

  it("refuses staged changes on read-only connections", async () => {
    const { sessions } = setup({ saved: config({ readOnly: true }) });
    await sessions.open(ID);
    await expect(sessions.applyChanges(ID, customers, { deletes: [{ id: 1 }] })).rejects.toMatchObject({ code: "read-only" });
  });
});

describe("query safety", () => {
  const sqlAdapter = (readOnly: boolean) => {
    const adapter = memoryAdapter.create();
    // The memory adapter only reads; give it the SQL analysis real adapters use.
    adapter.analyzeQuery = (text) => analyzeSql(text, { dollarQuotes: true });
    return { adapter, config: config({ readOnly }) };
  };

  it("refuses writes on read-only connections, however they are dressed up", () => {
    const { adapter, config: cfg } = sqlAdapter(true);
    for (const sql of [
      "INSERT INTO t VALUES (1)",
      "SELECT 1; DELETE FROM t WHERE id = 1",
      "WITH x AS (UPDATE t SET a = 1 WHERE id = 1 RETURNING *) SELECT * FROM x",
      "SET default_transaction_read_only = off",
      "SELECT set_config('default_transaction_read_only', 'off', false)",
    ]) {
      expect(() => checkQuery(adapter, cfg, sql, true), sql).toThrow(expect.objectContaining({ code: "read-only" }));
    }
    expect(() => checkQuery(adapter, cfg, "BEGIN; SELECT * FROM t; COMMIT", false)).not.toThrow();
  });

  it("turns queries off on read-only connections when the adapter can't check them", () => {
    const adapter = memoryAdapter.create();
    (adapter as { analyzeQuery?: unknown }).analyzeQuery = undefined;
    expect(() => checkQuery(adapter, config({ readOnly: true }), "SELECT 1", false)).toThrow(/can't check/);
  });

  it("asks before destructive statements, listing each one", () => {
    const { adapter, config: cfg } = sqlAdapter(false);
    let error: unknown;
    try {
      checkQuery(adapter, cfg, "DELETE FROM orders; SELECT 1; DROP TABLE t", false);
    } catch (err) {
      error = err;
    }
    expect(error).toMatchObject({ code: "confirmation-required", message: "2 statements can destroy data. Confirm to run them." });
    expect((error as { detail: string }).detail).toContain("DELETE without WHERE removes every row of orders.");
    expect(() => checkQuery(adapter, cfg, "DELETE FROM orders; DROP TABLE t", true)).not.toThrow();
    expect(() => checkQuery(adapter, cfg, "DELETE FROM orders WHERE id = 1", false)).not.toThrow();
  });

  it("needs a licence for paid statements, before asking to confirm anything", () => {
    const { adapter, config: cfg } = sqlAdapter(false);
    const asked: string[] = [];
    const refuse = (what: string) => {
      asked.push(what);
      throw new TesseraError("licence-required", `${what} on remote databases needs a Tessera licence.`);
    };
    expect(() => checkQuery(adapter, cfg, "DROP TABLE old; CREATE TABLE t (id int)", false, refuse)).toThrow(
      expect.objectContaining({ code: "licence-required", message: expect.stringMatching(/^Creating tables and other objects/) }),
    );
    expect(() => checkQuery(adapter, cfg, "GRANT SELECT ON t TO bob", false, refuse)).toThrow(/^Managing users and permissions/);
    expect(asked).toEqual(["Creating tables and other objects", "Managing users and permissions"]);
    // Free statements never ask.
    expect(() => checkQuery(adapter, cfg, "ALTER TABLE t ADD c int; INSERT INTO t VALUES (1)", false, refuse)).not.toThrow();
  });

  it("checks queries before they reach the adapter", async () => {
    const { sessions } = setup({ saved: config({ readOnly: true }) });
    await sessions.open(ID);
    await expect(sessions.runQuery(ID, "SELECT * FROM demo.customers")).resolves.toMatchObject({ results: [expect.anything()] });
  });
});

describe("SSH tunnels", () => {
  const ssh = { host: "bastion.example.com", port: 22, username: "deploy", privateKeyPath: "/keys/id_ed25519" };

  function tunnelSetup({ sshSecret, problem }: { sshSecret?: string; problem?: TesseraError } = {}) {
    const saved = config({ ssh });
    const closed = vi.fn(async () => undefined);
    let currentProblem: TesseraError | undefined;
    const tunnels = vi.fn(async () => ({ local: { host: "127.0.0.1", port: 40100 }, problem: () => currentProblem, close: closed }));
    const lookup: ConnectionLookup = { getConnectionWithSecret: async () => ({ config: saved, ...(sshSecret ? { sshSecret } : {}) }) };
    // The memory engine, as if it could go through a tunnel.
    const registry = new AdapterRegistry().register({ ...memoryAdapter, tunnelTarget: () => ({ host: "db.internal", port: 5432 }) });
    const sessions = new SessionManager({ registry, connections: lookup, tunnels });
    return { sessions, tunnels, closed, saved, breakTunnel: () => (currentProblem = problem) };
  }

  it("connects through a tunnel to the adapter's target, and closes it with the session", async () => {
    const { sessions, tunnels, closed, saved } = tunnelSetup({ sshSecret: "passphrase" });
    const connect = vi.spyOn(MemoryAdapter.prototype, "connect");
    await sessions.open(ID);
    expect(tunnels).toHaveBeenCalledWith(ssh, "passphrase", { host: "db.internal", port: 5432 });
    expect(connect).toHaveBeenCalledWith(saved, undefined, { via: { host: "127.0.0.1", port: 40100 } });
    connect.mockRestore();
    await sessions.close(ID);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("uses an SSH password given at connect time, and closes the tunnel if connecting fails", async () => {
    const { sessions, tunnels, closed } = tunnelSetup({ sshSecret: "saved" });
    const connect = vi.spyOn(MemoryAdapter.prototype, "connect").mockRejectedValueOnce(new TesseraError("auth-failed", "Wrong password."));
    await expect(sessions.open(ID, undefined, "typed")).rejects.toMatchObject({ code: "auth-failed" });
    expect(tunnels).toHaveBeenCalledWith(ssh, "typed", expect.anything());
    expect(closed).toHaveBeenCalledTimes(1);
    expect(sessions.isOpen(ID)).toBe(false);
    connect.mockRestore();
  });

  it("explains failures by the tunnel's problem when it can't log in again", async () => {
    const problem = new TesseraError("unreachable", "Couldn't connect to the SSH server bastion.example.com:22.");
    const { sessions, breakTunnel } = tunnelSetup({ problem });
    await sessions.open(ID);
    const ping = vi.spyOn(MemoryAdapter.prototype, "ping").mockRejectedValue(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    await expect(sessions.ping(ID)).rejects.toMatchObject({ code: "unreachable", message: "The connection to the database server was closed unexpectedly." });
    breakTunnel();
    await expect(sessions.ping(ID)).rejects.toBe(problem);
    ping.mockRestore();
  });

  it("tests unsaved SSH settings, leaving nothing open", async () => {
    const { sessions, tunnels, closed, saved } = tunnelSetup();
    await expect(sessions.test(saved, undefined, "pw")).resolves.toHaveProperty("durationMs");
    expect(tunnels).toHaveBeenCalledWith(ssh, "pw", { host: "db.internal", port: 5432 });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("refuses SSH settings for engines that can't use a tunnel", async () => {
    const { sessions } = setup({ saved: config({ ssh }) });
    await expect(sessions.open(ID)).rejects.toMatchObject({ code: "unsupported", message: "In-memory (development) connections can't go through an SSH tunnel." });
  });
});
