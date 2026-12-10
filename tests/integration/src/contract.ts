import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
  AdapterFactory,
  ConnectionConfig,
  DatabaseAdapter,
  DataRecord,
  ErrorCode,
  Filter,
  ObjectRef,
  ReadOptions,
  RecordBatch,
  StreamSource,
} from "@tessera/core";
import { CONTRACT_ROWS, IMPORT_TABLE, NEW_ROW, type ContractRow } from "./dataset.js";

/** What an adapter's setup file provides to run the contract against it. */
export interface ContractFixture {
  factory: AdapterFactory;
  /** Settings that connect to the test database. */
  config: ConnectionConfig;
  secret?: string;
  /** The contract table, e.g. `{ path: ["tessera", "public", "tessera_contract"], kind: "table" }`. */
  target: ObjectRef;
  /** The key field, when it isn't called `id` (e.g. MongoDB's `_id`). It holds each row's `id`. */
  key?: string;
  /** (Re)creates the contract table holding exactly CONTRACT_ROWS. Runs before every test, on a connected adapter. */
  reset(adapter: DatabaseAdapter): Promise<void>;
  queries: {
    /** Returns every row of the contract table. */
    selectAll: string;
    /** Fails with `query-failed` (e.g. a syntax error). */
    invalid: string;
    /** Runs for at least 5 seconds unless cancelled. */
    slow: string;
    /** A statement that would wipe the contract table, if the engine has one (e.g. DELETE without WHERE). */
    destructive?: string;
  };
  /**
   * Drops IMPORT_TABLE if it exists. Needed when the adapter declares
   * `tableCreation` and keeps data between connections.
   */
  dropImportTable?: string;
  /** A password the server must reject with `auth-failed`. Omit if the engine has no authentication. */
  wrongSecret?: string;
  /** Settings pointing at a port nothing listens on; connecting must fail with `unreachable`. */
  unreachableConfig?: ConnectionConfig;
  /** Stops containers etc. after the suite. */
  teardown?(): Promise<void>;
}

export interface ContractOptions {
  /** Skip the whole suite, e.g. when Docker isn't available locally. */
  skip?: boolean;
}

/**
 * Registers the shared contract tests for one adapter. Every adapter must
 * pass all of them, so the UI can treat every engine the same way.
 */
export function defineAdapterContract(
  name: string,
  setup: () => Promise<ContractFixture>,
  { skip = false }: ContractOptions = {},
): void {
  describe.skipIf(skip)(`${name} adapter contract`, () => {
    let fixture: ContractFixture;
    let adapter: DatabaseAdapter;

    beforeAll(async () => {
      fixture = await setup();
    });
    afterAll(async () => {
      await fixture?.teardown?.();
    });
    beforeEach(async () => {
      adapter = fixture.factory.create();
      await adapter.connect(fixture.config, fixture.secret);
      await fixture.reset(adapter);
    });
    afterEach(async () => {
      await adapter.disconnect();
    });

    const target = () => fixture.target;
    const key = () => fixture.key ?? "id";
    /** A contract row as the adapter stores it, with its id under the key field. */
    const asRecord = (r: ContractRow): DataRecord => ({ [key()]: r.id, name: r.name, score: r.score });
    const readAll = (options: Omit<ReadOptions, "limit"> = {}) => readAllPages(adapter, target(), options);
    const idsMatching = async (...filters: Filter[]) => (await readAll({ filters })).map((r) => r[key()]).sort(byNumber);

    describe("factory and connection", () => {
      it("declares the engine and capabilities it implements", () => {
        expect(fixture.factory.engine).toBe(fixture.config.engine);
        expect(adapter.engine).toBe(fixture.factory.engine);
        expect(adapter.capabilities).toEqual(fixture.factory.capabilities);
      });

      it("describes a connection form that covers the test connection's options", () => {
        const fields = fixture.factory.connectionFields;
        const keys = fields.map((f) => f.key);
        expect(new Set(keys).size, "field keys must be unique").toBe(keys.length);
        for (const key of Object.keys(fixture.config.options)) expect(keys, `no form field for option "${key}"`).toContain(key);
        for (const field of fields) {
          if (field.kind === "select") expect(field.choices.length).toBeGreaterThan(0);
        }
      });

      it("pings while connected", async () => {
        await expect(adapter.ping()).resolves.toBeUndefined();
      });

      it("fails with not-connected after disconnecting, and disconnecting twice is harmless", async () => {
        await adapter.disconnect();
        await expectCode(adapter.ping(), "not-connected");
        await expect(adapter.disconnect()).resolves.toBeUndefined();
      });

      it("rejects a wrong password with auth-failed", async (ctx) => {
        if (fixture.wrongSecret === undefined) return ctx.skip();
        const other = fixture.factory.create();
        await expectCode(other.connect(fixture.config, fixture.wrongSecret), "auth-failed");
        await other.disconnect();
      });

      it("reports a server that isn't there as unreachable", async (ctx) => {
        if (!fixture.unreachableConfig) return ctx.skip();
        const other = fixture.factory.create();
        await expectCode(other.connect(fixture.unreachableConfig, fixture.secret), "unreachable");
        await other.disconnect();
      });
    });

    describe("browsing", () => {
      it("lists namespaces level by level down to the contract table", async () => {
        let parent: ObjectRef | undefined;
        for (let depth = 1; depth <= target().path.length; depth++) {
          const children = await adapter.listNamespaces(parent);
          for (const child of children) {
            expect(child.path).toHaveLength(depth);
            expect(child.path.slice(0, -1)).toEqual(parent?.path ?? []);
          }
          const wanted = target().path.slice(0, depth);
          const found = children.find((c) => equalPaths(c.path, wanted));
          expect(found, `expected ${wanted.join(".")} among ${children.map((c) => c.path.join(".")).join(", ")}`).toBeDefined();
          if (depth < target().path.length) expect(found!.hasChildren).toBe(true);
          else expect(found!.kind).toBe(target().kind);
          parent = found;
        }
      });

      it("describes the contract table's fields and key", async () => {
        const info = await adapter.describe(target());
        expect(info.ref).toEqual(target());
        expect(info.keyFields).toEqual([key()]);
        const fields = Object.fromEntries(info.fields.map((f) => [f.name, f]));
        expect(Object.keys(fields)).toEqual(expect.arrayContaining([key(), "name", "score"]));
        expect(fields[key()]).toMatchObject({ isPrimaryKey: true, nullable: false });
        expect(fields["name"]).toMatchObject({ isPrimaryKey: false, nullable: false });
        expect(fields["score"]).toMatchObject({ isPrimaryKey: false, nullable: true });
        if (info.approximateCount !== undefined) expect(info.approximateCount).toBeGreaterThanOrEqual(0);
      });

      it("reports a missing table as not-found", async () => {
        const missing: ObjectRef = { ...target(), path: [...target().path.slice(0, -1), "tessera_missing_table"] };
        await expectCode(adapter.describe(missing), "not-found");
      });
    });

    describe("reading", () => {
      it("returns every row across pages, without duplicates", async () => {
        const pages: number[] = [];
        let cursor: string | undefined;
        const ids: unknown[] = [];
        do {
          const page = await adapter.read(target(), cursor === undefined ? { limit: 50 } : { limit: 50, cursor });
          expect(page.records.length).toBeLessThanOrEqual(50);
          pages.push(page.records.length);
          ids.push(...page.records.map((r) => r[key()]));
          cursor = page.nextCursor;
        } while (cursor !== undefined);
        expect(pages.length).toBeGreaterThanOrEqual(3);
        expect(ids.sort(byNumber)).toEqual(CONTRACT_ROWS.map((r) => r.id));
      });

      it("returns values exactly as stored, as plain JSON-compatible data", async () => {
        const records = await readAll({ sort: [{ field: key(), direction: "asc" }] });
        expect(records.map((r) => ({ id: r[key()], name: r["name"], score: r["score"] }))).toEqual(CONTRACT_ROWS);
        expect(JSON.parse(JSON.stringify(records))).toEqual(records);
      });

      it("returns field info with each page", async () => {
        const page = await adapter.read(target(), { limit: 1 });
        expect(page.fields.map((f) => f.name)).toEqual(expect.arrayContaining([key(), "name", "score"]));
      });

      it("sorts, including across pages", async () => {
        const desc = await adapter.read(target(), { limit: 5, sort: [{ field: key(), direction: "desc" }] });
        expect(desc.records.map((r) => r[key()])).toEqual([120, 119, 118, 117, 116]);
        const byName = await adapter.read(target(), { limit: 3, sort: [{ field: "name", direction: "asc" }] });
        expect(byName.records.map((r) => r["name"])).toEqual(["name-001", "name-002", "name-003"]);
        const all = await readAll({ sort: [{ field: key(), direction: "asc" }] });
        expect(all.map((r) => r[key()])).toEqual(CONTRACT_ROWS.map((r) => r.id));
      });

      it("filters with every operator", async () => {
        const expected = (keep: (r: (typeof CONTRACT_ROWS)[number]) => boolean) => CONTRACT_ROWS.filter(keep).map((r) => r.id);
        expect(await idsMatching({ field: key(), op: "eq", value: 7 })).toEqual([7]);
        expect(await idsMatching({ field: key(), op: "neq", value: 7 })).toEqual(expected((r) => r.id !== 7));
        expect(await idsMatching({ field: key(), op: "lt", value: 4 })).toEqual([1, 2, 3]);
        expect(await idsMatching({ field: key(), op: "lte", value: 3 })).toEqual([1, 2, 3]);
        expect(await idsMatching({ field: key(), op: "gt", value: 117 })).toEqual([118, 119, 120]);
        expect(await idsMatching({ field: key(), op: "gte", value: 118 })).toEqual([118, 119, 120]);
        expect(await idsMatching({ field: "name", op: "contains", value: "NAME-01" })).toEqual(expected((r) => r.name.startsWith("name-01")));
        expect(await idsMatching({ field: "score", op: "isNull" })).toEqual(expected((r) => r.score === null));
        expect(await idsMatching({ field: "score", op: "notNull" })).toEqual(expected((r) => r.score !== null));
        expect(await idsMatching({ field: "score", op: "gt", value: 99 })).toEqual(expected((r) => r.score !== null && r.score > 99));
      });

      it("combines filters with AND", async () => {
        expect(await idsMatching({ field: key(), op: "gt", value: 100 }, { field: "score", op: "isNull" })).toEqual([110, 120]);
      });

      it("rejects a filter on an unknown field as invalid-input", async () => {
        await expectCode(adapter.read(target(), { limit: 5, filters: [{ field: "no_such_field", op: "eq", value: 1 }] }), "invalid-input");
      });

      it("stops a read whose signal is already aborted", async () => {
        const controller = new AbortController();
        controller.abort();
        await expectCode(adapter.read(target(), { limit: 5 }, { signal: controller.signal }), "cancelled");
      });
    });

    describe("writing", () => {
      it("inserts a record", async () => {
        expect(await adapter.insert(target(), [asRecord(NEW_ROW)])).toEqual({ affected: 1 });
        const [row] = await readAll({ filters: [{ field: key(), op: "eq", value: NEW_ROW.id }] });
        expect(row).toMatchObject(asRecord(NEW_ROW));
      });

      it("rejects a duplicate key with constraint-violation and changes nothing", async () => {
        await expectCode(adapter.insert(target(), [asRecord({ id: 1, name: "dup", score: 1.5 })]), "constraint-violation");
        expect(await readAll()).toHaveLength(CONTRACT_ROWS.length);
      });

      it("updates a record by key, including setting null", async () => {
        expect(await adapter.update(target(), { [key()]: 5 }, { name: "renamed", score: null })).toEqual({ affected: 1 });
        const [row] = await readAll({ filters: [{ field: key(), op: "eq", value: 5 }] });
        expect(row).toMatchObject(asRecord({ id: 5, name: "renamed", score: null }));
      });

      it("updates nothing when the key doesn't exist", async () => {
        expect(await adapter.update(target(), { [key()]: 9999 }, { name: "ghost" })).toEqual({ affected: 0 });
      });

      it("deletes records by key and counts only the ones that existed", async () => {
        expect(await adapter.delete(target(), [{ [key()]: 1 }, { [key()]: 2 }, { [key()]: 9999 }])).toEqual({ affected: 2 });
        expect(await idsMatching({ field: key(), op: "lte", value: 3 })).toEqual([3]);
      });
    });

    describe("transactions", () => {
      it("offers applyChanges exactly when it declares transactions", () => {
        expect(typeof adapter.applyChanges === "function").toBe(adapter.capabilities.transactions);
      });

      it("applies deletes, then updates, then inserts together", async (ctx) => {
        if (!adapter.applyChanges) return ctx.skip();
        const result = await adapter.applyChanges(target(), {
          deletes: [{ [key()]: 1 }],
          updates: [{ key: { [key()]: 2 }, changes: { name: "two" } }],
          inserts: [asRecord(NEW_ROW), asRecord({ id: 1, name: "reinserted", score: null })],
        });
        expect(result).toEqual({ deleted: 1, updated: 1, inserted: 2 });
        const rows = await readAll({ filters: [{ field: key(), op: "lte", value: 2 }], sort: [{ field: key(), direction: "asc" }] });
        expect(rows.map((r) => ({ id: r[key()], name: r["name"] }))).toEqual([
          { id: 1, name: "reinserted" },
          { id: 2, name: "two" },
        ]);
      });

      it("changes nothing when any part fails", async (ctx) => {
        if (!adapter.applyChanges) return ctx.skip();
        await expectCode(
          adapter.applyChanges(target(), {
            deletes: [{ [key()]: 3 }],
            updates: [{ key: { [key()]: 4 }, changes: { name: "changed" } }],
            inserts: [asRecord({ id: 5, name: "duplicate", score: 1.5 })],
          }),
          "constraint-violation",
        );
        expect(await idsMatching({ field: key(), op: "eq", value: 3 })).toEqual([3]);
        const [row4] = await readAll({ filters: [{ field: key(), op: "eq", value: 4 }] });
        expect(row4?.["name"]).toBe("name-004");
      });

      it("rolls back when an update or delete matches no row", async (ctx) => {
        if (!adapter.applyChanges) return ctx.skip();
        await expectCode(
          adapter.applyChanges(target(), { deletes: [{ [key()]: 6 }], updates: [{ key: { [key()]: 99_999 }, changes: { name: "ghost" } }] }),
          "not-found",
        );
        expect(await idsMatching({ field: key(), op: "eq", value: 6 })).toEqual([6]);
      });

      it("previews changes without applying them", async (ctx) => {
        if (!adapter.previewChanges) return ctx.skip();
        const preview = await adapter.previewChanges(target(), {
          deletes: [{ [key()]: 7 }],
          updates: [{ key: { [key()]: 8 }, changes: { name: "it's previewed" } }],
          inserts: [asRecord(NEW_ROW)],
        });
        expect(preview.length).toBeGreaterThanOrEqual(3);
        // How values are quoted depends on the engine; the value must be there.
        expect(preview.join("\n")).toMatch(/it.{1,2}s previewed/);
        expect(await idsMatching({ field: key(), op: "eq", value: 7 })).toEqual([7]);
        expect(await idsMatching({ field: key(), op: "eq", value: NEW_ROW.id })).toEqual([]);
      });
    });

    describe("document editing", () => {
      const has = () => adapter.capabilities.documentEditing === true;

      it("offers the document methods exactly when it declares documentEditing", () => {
        for (const method of [adapter.getDocument, adapter.replaceDocument, adapter.insertDocument]) {
          expect(typeof method === "function").toBe(has());
        }
      });

      it("reads one document, and reports a missing one as not-found", async (ctx) => {
        if (!has()) return ctx.skip();
        expect(await adapter.getDocument!(target(), { [key()]: 5 })).toMatchObject({ name: "name-005" });
        await expectCode(adapter.getDocument!(target(), { [key()]: 99_999 }), "not-found");
      });

      it("replaces a whole document, removing fields left out and keeping the key", async (ctx) => {
        if (!has()) return ctx.skip();
        expect(await adapter.replaceDocument!(target(), { [key()]: 5 }, { name: "replaced" })).toEqual({ affected: 1 });
        const [row] = await readAll({ filters: [{ field: key(), op: "eq", value: 5 }] });
        expect(row?.["name"]).toBe("replaced");
        expect(row?.["score"] ?? null).toBeNull();
        await expectCode(adapter.replaceDocument!(target(), { [key()]: 99_999 }, { name: "ghost" }), "not-found");
      });

      it("inserts a document and returns its key", async (ctx) => {
        if (!has()) return ctx.skip();
        expect(await adapter.insertDocument!(target(), { [key()]: 2000, name: "doc", tags: ["a", "b"] })).toEqual({ [key()]: 2000 });
        expect(await adapter.getDocument!(target(), { [key()]: 2000 })).toMatchObject({ name: "doc", tags: ["a", "b"] });
        await expectCode(adapter.insertDocument!(target(), { [key()]: 1, name: "dup" }), "constraint-violation");
      });
    });

    describe("key editing", () => {
      const has = () => adapter.capabilities.keyEditing === true;

      it("offers the key methods exactly when it declares keyEditing", () => {
        for (const method of [adapter.getKey, adapter.putKey]) expect(typeof method === "function").toBe(has());
      });

      it("reads a whole key, and reports a missing one as not-found", async (ctx) => {
        if (!has()) return ctx.skip();
        const entry = await adapter.getKey!(target(), { [key()]: 5 });
        expect(entry.data).toMatchObject({ value: { name: "name-005" } });
        await expectCode(adapter.getKey!(target(), { [key()]: 99_999 }), "not-found");
      });

      it("creates a key of another type with an expiry, and refuses one that exists", async (ctx) => {
        if (!has()) return ctx.skip();
        // Row 5's full name, with 2000 for its id.
        const name = `${(await adapter.getKey!(target(), { [key()]: 5 })).name.slice(0, -1)}2000`;
        expect(await adapter.putKey!(target(), undefined, { name, ttl: 600, data: { type: "list", value: ["a", "b"] } })).toEqual({ [key()]: 2000 });
        const created = await adapter.getKey!(target(), { [key()]: 2000 });
        expect(created.data).toEqual({ type: "list", value: ["a", "b"] });
        expect(created.ttl).toBeGreaterThan(590);
        await expectCode(adapter.putKey!(target(), undefined, { name, data: { type: "string", value: "x" } }), "constraint-violation");
      });

      it("replaces a key's value, keeping its expiry unless given", async (ctx) => {
        if (!has()) return ctx.skip();
        const { name } = await adapter.getKey!(target(), { [key()]: 5 });
        await adapter.putKey!(target(), { [key()]: 5 }, { name, ttl: 600, data: { type: "hash", value: { name: "edited" } } });
        await adapter.putKey!(target(), { [key()]: 5 }, { name, data: { type: "hash", value: { name: "edited again" } } });
        const entry = await adapter.getKey!(target(), { [key()]: 5 });
        expect(entry.data).toEqual({ type: "hash", value: { name: "edited again" } });
        expect(entry.ttl).toBeGreaterThan(590);
      });
    });

    describe("streaming (export)", () => {
      const collect = async (source: StreamSource, signal?: AbortSignal): Promise<RecordBatch[]> => {
        const batches: RecordBatch[] = [];
        for await (const batch of adapter.stream!(source, signal ? { signal } : undefined)) batches.push(batch);
        return batches;
      };
      const rowsOf = (batches: RecordBatch[]) => batches.flatMap((b) => b.records).map((r) => ({ id: r[key()], name: r["name"], score: r["score"] }));

      it("offers stream exactly when it declares streaming", () => {
        expect(typeof adapter.stream === "function").toBe(adapter.capabilities.streaming === true);
      });

      it("streams a whole table, with the values read returns", async (ctx) => {
        if (!adapter.stream) return ctx.skip();
        const batches = await collect({ kind: "read", target: target() });
        expect([...rowsOf(batches)].sort((a, b) => byNumber(a.id, b.id))).toEqual(CONTRACT_ROWS);
        expect(batches[0]?.fields.map((f) => f.name)).toEqual(expect.arrayContaining([key(), "name", "score"]));
        expect(JSON.parse(JSON.stringify(batches))).toEqual(batches);
      });

      it("applies the grid's filters and sort", async (ctx) => {
        if (!adapter.stream) return ctx.skip();
        const batches = await collect({ kind: "read", target: target(), filters: [{ field: "score", op: "notNull" }], sort: [{ field: key(), direction: "desc" }] });
        expect(rowsOf(batches).map((r) => r.id)).toEqual(CONTRACT_ROWS.filter((r) => r.score !== null).map((r) => r.id).reverse());
      });

      it("streams every row of a query", async (ctx) => {
        if (!adapter.stream) return ctx.skip();
        const batches = await collect({ kind: "query", text: fixture.queries.selectAll });
        expect(rowsOf(batches)).toHaveLength(CONTRACT_ROWS.length);
        expect(batches[0]?.fields.map((f) => f.name)).toEqual(expect.arrayContaining([key(), "name", "score"]));
      });

      it("still says what the fields are when nothing matches", async (ctx) => {
        if (!adapter.stream) return ctx.skip();
        const batches = await collect({ kind: "read", target: target(), filters: [{ field: key(), op: "eq", value: -1 }] });
        expect(batches).toHaveLength(1);
        expect(batches[0]?.records).toEqual([]);
        expect(batches[0]?.fields.map((f) => f.name)).toEqual(expect.arrayContaining([key(), "name", "score"]));
      });

      it("can be stopped part way, leaving the connection working", async (ctx) => {
        if (!adapter.stream) return ctx.skip();
        for await (const batch of adapter.stream({ kind: "read", target: target() })) {
          expect(batch.records.length).toBeGreaterThan(0);
          break;
        }
        await expect(adapter.ping()).resolves.toBeUndefined();
        expect(rowsOf(await collect({ kind: "read", target: target() }))).toHaveLength(CONTRACT_ROWS.length);
      });

      it("stops when its signal aborts, and reports a bad query as query-failed", async (ctx) => {
        if (!adapter.stream) return ctx.skip();
        const controller = new AbortController();
        controller.abort();
        await expectCode(collect({ kind: "read", target: target() }, controller.signal), "cancelled");
        await expectCode(collect({ kind: "query", text: fixture.queries.invalid }), "query-failed");
        await expect(adapter.ping()).resolves.toBeUndefined();
      });
    });

    describe("table creation (import)", () => {
      const parent = (): ObjectRef => ({
        path: target().path.slice(0, -1),
        kind: target().path.length === 3 || (target().path.length === 2 && adapter.capabilities.schemas) ? "schema" : "database",
      });
      const dropImported = async () => {
        if (fixture.dropImportTable) await adapter.runQuery(fixture.dropImportTable);
      };

      it("offers createTable exactly when it declares tableCreation", () => {
        expect(typeof adapter.createTable === "function").toBe(adapter.capabilities.tableCreation !== undefined);
      });

      it("creates a table with a column of each kind, which takes the values an import sends", async (ctx) => {
        if (!adapter.createTable) return ctx.skip();
        const types = adapter.capabilities.tableCreation?.types;
        const columns = (["text", "integer", "number", "boolean", "date", "datetime"] as const).map((kind) => ({ name: `a ${kind}`, type: types?.[kind] ?? "" }));
        await dropImported();
        try {
          const created = await adapter.createTable(parent(), IMPORT_TABLE, columns);
          expect(created.path).toEqual([...parent().path, IMPORT_TABLE]);
          const row = { "a text": `it\u2019s "quoted", with, commas`, "a integer": 42, "a number": 2.5, "a boolean": true, "a date": "2024-02-29", "a datetime": "2024-02-29 13:45:06" };
          const empty = Object.fromEntries(columns.map((c) => [c.name, null]));
          expect((await adapter.insert(created, [row, empty])).affected).toBe(2);

          const info = await adapter.describe(created);
          // Engines may add a row id of their own (SQLite shows rowid) to a table without a key.
          if (types) expect(info.fields.map((f) => f.name)).toEqual(expect.arrayContaining(columns.map((c) => c.name)));
          const { records } = await adapter.read(created, { limit: 10 });
          expect(records).toHaveLength(2);
          const [read] = records.filter((r) => r["a text"] !== null && r["a text"] !== undefined);
          expect(read?.["a text"]).toBe(row["a text"]);
          expect(Number(read?.["a integer"])).toBe(42);
          expect(Number(read?.["a number"])).toBe(2.5);
          expect([true, 1, "1"]).toContain(read?.["a boolean"]);
          expect(String(read?.["a date"])).toMatch(/^2024-02-29/);
          expect(String(read?.["a datetime"])).toMatch(/^2024-02-29[ T]13:45:06/);
        } finally {
          await dropImported();
        }
      });

      it("refuses a bad column type, and a table that already exists", async (ctx) => {
        if (!adapter.createTable || !adapter.capabilities.tableCreation?.types) return ctx.skip();
        await expectCode(adapter.createTable(parent(), IMPORT_TABLE, [{ name: "a", type: "int); DROP TABLE x; --" }]), "invalid-input");
        await expect(adapter.createTable(parent(), target().path.at(-1)!, [{ name: "a", type: adapter.capabilities.tableCreation.types.text }])).rejects.toThrow();
      });
    });

    describe("queries", () => {
      it("runs a query and returns its rows and fields", async () => {
        const result = await adapter.runQuery(fixture.queries.selectAll);
        expect(result.durationMs).toBeGreaterThanOrEqual(0);
        const rows = result.results.find((r) => r.records.length > 0);
        expect(rows?.records).toHaveLength(CONTRACT_ROWS.length);
        expect(rows?.fields.map((f) => f.name)).toEqual(expect.arrayContaining([key(), "name", "score"]));
      });

      it("analyses queries when it can: reads are reads, destructive statements are flagged", (ctx) => {
        if (!adapter.analyzeQuery) return ctx.skip();
        expect(adapter.analyzeQuery(fixture.queries.selectAll).map((s) => s.kind)).toEqual(["read"]);
        if (fixture.queries.destructive) {
          const [statement] = adapter.analyzeQuery(fixture.queries.destructive);
          expect(statement?.kind).toBe("write");
          expect(statement?.destructive).toEqual(expect.any(String));
        }
      });

      it("reports a bad query as query-failed", async () => {
        await expectCode(adapter.runQuery(fixture.queries.invalid), "query-failed");
      });

      it("cancels a running query, and the connection keeps working", async () => {
        const controller = new AbortController();
        const started = performance.now();
        const running = adapter.runQuery(fixture.queries.slow, { signal: controller.signal });
        setTimeout(() => controller.abort(), 300);
        await expectCode(running, "cancelled");
        expect(performance.now() - started).toBeLessThan(4000);
        await expect(adapter.ping()).resolves.toBeUndefined();
      });
    });
  });
}

async function readAllPages(adapter: DatabaseAdapter, target: ObjectRef, options: Omit<ReadOptions, "limit">): Promise<DataRecord[]> {
  const records: DataRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await adapter.read(target, cursor === undefined ? { ...options, limit: 50 } : { ...options, limit: 50, cursor });
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return records;
}

async function expectCode(promise: Promise<unknown>, code: ErrorCode): Promise<void> {
  await expect(promise).rejects.toMatchObject({ name: expect.any(String), code });
}

function equalPaths(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((part, i) => part === b[i]);
}

function byNumber(a: unknown, b: unknown): number {
  return Number(a) - Number(b);
}
