import { describe, expect, it } from "vitest";
import { analyzeSql, splitSql } from "./sql-analysis.js";

const pg = { dollarQuotes: true };
const kinds = (sql: string) => analyzeSql(sql, pg).map((s) => `${s.command}:${s.kind}`);
const destructive = (sql: string) => analyzeSql(sql, pg).map((s) => s.destructive ?? null);

describe("splitSql", () => {
  it("splits on semicolons outside strings, names, comments and $$ bodies", () => {
    const sql = `SELECT 'a;b', "c;d" -- e;f
      ; /* g; /* nested; */ h */ SELECT 1;
      CREATE FUNCTION f() RETURNS int AS $body$ BEGIN; RETURN 1; END $body$ LANGUAGE plpgsql;
      SELECT $$x;y$$; SELECT $1;`;
    expect(splitSql(sql, pg).map((s) => s.text.replace(/\s+/g, " ").slice(0, 20))).toEqual([
      `SELECT 'a;b', "c;d" `,
      "/* g; /* nested; */ ",
      "CREATE FUNCTION f() ",
      "SELECT $$x;y$$",
      "SELECT $1",
    ]);
  });

  it("drops empty and comment-only statements", () => {
    expect(splitSql(";; -- nothing\n /* here */ ;", pg)).toEqual([]);
  });

  it("handles '' and E'\\'' escapes, and MySQL backslashes and backticks", () => {
    expect(splitSql("SELECT 'it''s; fine'; SELECT E'a\\'; b'", pg)).toHaveLength(2);
    expect(splitSql("SELECT 'a\\'; b', `x;y` # c;d\n; SELECT 2", { mysql: true, backticks: true })).toHaveLength(2);
  });
});

describe("analyzeSql", () => {
  it("classifies reads, writes and transaction control", () => {
    expect(kinds("SELECT 1; WITH x AS (SELECT 1) SELECT * FROM x; SHOW search_path; EXPLAIN SELECT 1; VALUES (1); TABLE t")).toEqual([
      "SELECT:read",
      "WITH:read",
      "SHOW:read",
      "EXPLAIN:read",
      "VALUES:read",
      "TABLE:read",
    ]);
    expect(kinds("BEGIN; SET search_path = x; COMMIT; ROLLBACK")).toEqual(["BEGIN:control", "SET:control", "COMMIT:control", "ROLLBACK:control"]);
    expect(kinds("INSERT INTO t VALUES (1); CREATE TABLE t (id int); VACUUM; CALL p(); DO $$ BEGIN END $$; GRANT x TO y")).toEqual([
      "INSERT:write",
      "CREATE:write",
      "VACUUM:write",
      "CALL:write",
      "DO:write",
      "GRANT:write",
    ]);
  });

  it("treats reads that hide writes as writes", () => {
    expect(kinds("WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone")).toEqual(["WITH:write"]);
    expect(kinds("EXPLAIN ANALYZE UPDATE t SET a = 1 WHERE id = 1")).toEqual(["EXPLAIN:write"]);
    expect(kinds("SELECT * INTO copy FROM t")).toEqual(["SELECT:write"]);
    // Locking clauses and string contents are not writes.
    expect(kinds("SELECT * FROM t FOR UPDATE; SELECT 'DELETE FROM t'; SELECT replace(name, 'a', 'b') FROM t")).toEqual([
      "SELECT:read",
      "SELECT:read",
      "SELECT:read",
    ]);
  });

  it("treats attempts to leave read-only mode as writes", () => {
    expect(
      kinds(`SET default_transaction_read_only = off;
        SELECT set_config('default_transaction_read_only', 'off', false);
        BEGIN READ WRITE;
        SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE;
        SET transaction_read_only TO off;
        SET ROLE admin`),
    ).toEqual(["SET:write", "SELECT:write", "BEGIN:write", "SET:write", "SET:write", "SET:write"]);
    expect(kinds("BEGIN READ ONLY")).toEqual(["BEGIN:control"]);
  });

  it("flags statements that can wipe data", () => {
    expect(destructive("DELETE FROM shop.orders")).toEqual(["DELETE without WHERE removes every row of shop.orders."]);
    expect(destructive(`UPDATE "Shop"."Orders" SET status = 'x'`)).toEqual(["UPDATE without WHERE changes every row of Shop.Orders."]);
    expect(destructive("DROP TABLE t; DROP SCHEMA s CASCADE")).toEqual([
      "DROP TABLE permanently removes the table and everything in it.",
      "DROP SCHEMA permanently removes the schema and everything in it.",
    ]);
    expect(destructive("TRUNCATE orders")).toEqual(["TRUNCATE removes every row of orders."]);
    expect(destructive("ALTER TABLE t DROP COLUMN c")).toEqual(["ALTER … DROP permanently removes a column, constraint or other part of the object."]);
    expect(destructive("WITH x AS (DELETE FROM t RETURNING id) SELECT * FROM x")).toEqual(["DELETE without WHERE removes every row of t."]);
    // A WHERE inside a subquery doesn't count for the outer UPDATE.
    expect(destructive("UPDATE t SET a = (SELECT max(b) FROM u WHERE u.id = 1)")).toEqual(["UPDATE without WHERE changes every row of t."]);
  });

  it("doesn't flag statements limited by WHERE, or clauses that look similar", () => {
    expect(
      destructive(`DELETE FROM t WHERE id = 1;
        UPDATE t SET a = 1 WHERE id IN (SELECT id FROM u);
        DELETE FROM t USING u WHERE t.id = u.id;
        INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 2;
        ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (u) REFERENCES u ON DELETE CASCADE;
        SELECT * FROM t FOR UPDATE;
        SELECT 'DROP TABLE t'`),
    ).toEqual([null, null, null, null, null, null, null]);
  });
});

describe("statementAt", () => {
  const sql = "SELECT 1;\n\n-- note\nSELECT 'a;b'\n  FROM t;\nDELETE FROM t WHERE id = 1";
  it("finds the statement around the cursor, with its position", async () => {
    const { statementAt } = await import("./sql-analysis.js");
    expect(statementAt(sql, 3, pg)?.text).toBe("SELECT 1");
    expect(statementAt(sql, sql.indexOf("FROM t;"), pg)?.text).toBe("-- note\nSELECT 'a;b'\n  FROM t");
    const last = statementAt(sql, sql.length, pg)!;
    expect(last.text).toBe("DELETE FROM t WHERE id = 1");
    expect(sql.slice(last.start, last.end)).toBe(last.text);
    // Just after "SELECT 1;" the cursor still belongs to it.
    expect(statementAt(sql, 9, pg)?.text).toBe("SELECT 1");
    expect(statementAt("", 0, pg)).toBeUndefined();
  });
});

describe("SQLite dialect", () => {
  const lite = { sqlite: true };
  it("keeps trigger bodies whole and reads [bracket] and `backtick` names", () => {
    const sql = `CREATE TRIGGER audit AFTER UPDATE ON [order items] BEGIN
        INSERT INTO log VALUES (CASE WHEN new.x > 0 THEN 'up' ELSE 'down' END);
        UPDATE \`totals\` SET n = n + 1;
      END;
      SELECT * FROM [a;b]; DELETE FROM t`;
    const statements = analyzeSql(sql, lite);
    expect(statements.map((s) => s.command)).toEqual(["CREATE", "SELECT", "DELETE"]);
    expect(statements[0]?.text).toMatch(/^CREATE TRIGGER[\s\S]*END$/);
    expect(statements[2]?.destructive).toEqual(expect.any(String));
  });

  it("treats reading pragmas as reads and setting them as writes", () => {
    const kinds = analyzeSql("PRAGMA table_info(t); PRAGMA main.foreign_keys; PRAGMA foreign_keys = OFF; PRAGMA main.optimize; VACUUM", lite).map((s) => s.kind);
    expect(kinds).toEqual(["read", "read", "write", "write", "write"]);
  });
});

describe("T-SQL dialect", () => {
  const ts = { tsql: true };
  const analyze = (sql: string) => analyzeSql(sql, ts).map((s) => [s.command, s.kind, s.destructive ?? null]);

  it("splits at GO lines, reads [names], @variables and #temp tables", () => {
    expect(analyze("SELECT * FROM [order items]\nGO\nSELECT @x, * FROM #tmp\ngo 2\nPRINT 'GO'")).toEqual([
      ["SELECT", "read", null],
      ["SELECT", "read", null],
      ["PRINT", "control", null],
    ]);
  });

  it("finds writes and destructive statements anywhere in a batch without semicolons", () => {
    expect(analyze("SELECT 1\nDELETE FROM t\nSELECT * FROM u WHERE x = 1")).toEqual([["SELECT", "write", "DELETE without WHERE removes every row of t."]]);
    expect(analyze("SELECT 1 UPDATE t SET a = 1")).toEqual([["SELECT", "write", "UPDATE without WHERE changes every row of t."]]);
    expect(analyze("UPDATE t SET a = 1 WHERE id = 2 SELECT 1")).toEqual([["UPDATE", "write", null]]);
    expect(analyze("DELETE t FROM t JOIN u ON u.id = t.id WHERE u.gone = 1")).toEqual([["DELETE", "write", null]]);
    expect(analyze("SELECT 1 DROP TABLE dbo.t")[0]?.[2]).toMatch(/DROP TABLE/);
    expect(analyze("TRUNCATE TABLE dbo.t")[0]?.[2]).toMatch(/every row of dbo\.t/);
    expect(analyze("INSERT INTO t (a) SELECT a FROM u")).toEqual([["INSERT", "write", null]]);
    expect(analyze("SELECT a INTO #copy FROM t")).toEqual([["SELECT", "write", null]]);
    expect(analyze("sp_who")).toEqual([["SP_WHO", "write", null]]);
    expect(analyze("BEGIN TRAN; SET NOCOUNT ON; DECLARE @n int = 1")).toEqual([
      ["BEGIN", "control", null],
      ["SET", "control", null],
      ["DECLARE", "control", null],
    ]);
  });

  it("splits text into batches for the server at GO lines only", async () => {
    const { splitTsqlBatches } = await import("./sql-analysis.js");
    expect(splitTsqlBatches("DECLARE @a int = 1; SELECT @a;\nGO\n\n-- just a comment\nGO 3\nCREATE VIEW v AS SELECT 1 AS one\r\ngo")).toEqual([
      "DECLARE @a int = 1; SELECT @a;",
      "CREATE VIEW v AS SELECT 1 AS one",
    ]);
  });
});

describe("Oracle dialect", () => {
  const ora = { oracle: true };
  const texts = (sql: string) => analyzeSql(sql, ora).map((s) => s.text);
  const analyze = (sql: string) => analyzeSql(sql, ora).map((s) => [s.command, s.kind, s.destructive ?? null]);

  it("keeps PL/SQL blocks whole, with their final semicolon", () => {
    const sql = [
      "SELECT 1 FROM dual;",
      "BEGIN",
      "  IF 1 = 1 THEN NULL; END IF;",
      "  FOR r IN (SELECT 1 FROM dual) LOOP NULL; END LOOP;",
      "  CASE WHEN 1 = 1 THEN NULL; END CASE;",
      "  BEGIN NULL; END;",
      "END;",
      "DECLARE n NUMBER := CASE WHEN 1 = 1 THEN 1 END; BEGIN n := 2; END;",
      "SELECT 2 FROM dual",
    ].join("\n");
    expect(texts(sql)).toEqual([
      "SELECT 1 FROM dual",
      sql.slice(sql.indexOf("BEGIN"), sql.indexOf("END;\nDECLARE") + 4),
      "DECLARE n NUMBER := CASE WHEN 1 = 1 THEN 1 END; BEGIN n := 2; END;",
      "SELECT 2 FROM dual",
    ]);
  });

  it("runs program units to a / line, and / ends any statement", () => {
    const sql = "CREATE OR REPLACE PACKAGE p AS\n  PROCEDURE a;\nEND p;\n/\nCREATE OR REPLACE PACKAGE BODY p AS\n  PROCEDURE a IS BEGIN NULL; END;\nEND p;\n/\nSELECT 1 FROM dual\n/\nSELECT 'a / b', 3/4 FROM dual";
    expect(texts(sql)).toEqual([
      "CREATE OR REPLACE PACKAGE p AS\n  PROCEDURE a;\nEND p;",
      "CREATE OR REPLACE PACKAGE BODY p AS\n  PROCEDURE a IS BEGIN NULL; END;\nEND p;",
      "SELECT 1 FROM dual",
      "SELECT 'a / b', 3/4 FROM dual",
    ]);
    expect(texts("CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN :new.id := 1; END;")).toHaveLength(1);
  });

  it("reads q-quoted strings and names with $ and #", () => {
    expect(texts("SELECT q'[it's; here]', Q'{a'b}', nq'!x;!' FROM v$session; SELECT x# FROM t")).toEqual([
      "SELECT q'[it's; here]', Q'{a'b}', nq'!x;!' FROM v$session",
      "SELECT x# FROM t",
    ]);
    expect(analyze("SELECT q'[DELETE FROM t]' FROM dual")).toEqual([["SELECT", "read", null]]);
  });

  it("classifies statements, PL/SQL as writes, and flags destructive ones", () => {
    expect(analyze("SELECT * FROM t FOR UPDATE")).toEqual([["SELECT", "read", null]]);
    expect(analyze("ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY'")).toEqual([["ALTER", "control", null]]);
    expect(analyze("COMMIT; ROLLBACK; SET TRANSACTION READ ONLY")).toEqual([
      ["COMMIT", "control", null],
      ["ROLLBACK", "control", null],
      ["SET", "control", null],
    ]);
    expect(analyze("BEGIN DBMS_SESSION.SLEEP(1); END;")).toEqual([["BEGIN", "write", null]]);
    expect(analyze('BEGIN UPDATE t SET a = 1 WHERE id = 1; DELETE FROM "T"; END;')[0]?.[2]).toBe("DELETE without WHERE removes every row of T.");
    expect(analyze("CREATE PROCEDURE p AS BEGIN DELETE FROM t; END;")).toEqual([["CREATE", "write", null]]);
    expect(analyze("DROP TABLE t PURGE")[0]?.[2]).toMatch(/DROP TABLE/);
    expect(analyze("MERGE INTO t USING u ON (t.id = u.id) WHEN MATCHED THEN UPDATE SET t.a = u.a")[0]?.[1]).toBe("write");
  });
});
