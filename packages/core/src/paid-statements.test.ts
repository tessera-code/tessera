import { describe, expect, it } from "vitest";
import { PAID_STATEMENTS } from "./adapter.js";
import { analyzeMongoShell } from "./mongo-shell.js";
import { analyzeRedis } from "./redis-command.js";
import { analyzeSql, type SqlDialect } from "./sql-analysis.js";

const { objects, users, backup, replication } = PAID_STATEMENTS;
const paidOf = (sql: string, dialect?: SqlDialect) => analyzeSql(sql, dialect).map((s) => s.paid);

describe("paid SQL statements", () => {
  it("marks creating objects", () => {
    expect(paidOf("CREATE TABLE t (id int); CREATE OR REPLACE VIEW v AS SELECT 1; CREATE INDEX i ON t (id)")).toEqual([objects, objects, objects]);
    expect(paidOf("create schema s", { dollarQuotes: true })).toEqual([objects]);
    expect(paidOf("CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE c SET n = n + 1; END;", { sqlite: true })).toEqual([objects]);
  });

  it("marks user and permission management", () => {
    expect(paidOf("CREATE USER bob; CREATE ROLE readers; GRANT SELECT ON t TO bob; REVOKE ALL ON t FROM bob")).toEqual([users, users, users, users]);
    expect(paidOf("ALTER USER bob IDENTIFIED BY 'x'; DROP ROLE readers; ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO r")).toEqual([users, users, users]);
    expect(paidOf("SET PASSWORD FOR bob = 'x'; RENAME USER bob TO rob", { mysql: true })).toEqual([users, users]);
  });

  it("marks backup, restore and replication", () => {
    expect(paidOf("BACKUP DATABASE shop TO DISK = 'x.bak'\nRESTORE DATABASE shop FROM DISK = 'x.bak'", { tsql: true })).toEqual([backup]);
    expect(paidOf("CHANGE REPLICATION SOURCE TO SOURCE_HOST = 'a'; START REPLICA; STOP SLAVE", { mysql: true })).toEqual([replication, replication, replication]);
  });

  it("leaves data, reads and changes to existing objects free", () => {
    const free = "SELECT * FROM t; INSERT INTO t VALUES (1); UPDATE t SET password = 'x' WHERE id = 1; DELETE FROM t WHERE id = 1; ALTER TABLE t ADD c int; DROP TABLE t; TRUNCATE t; SHOW CREATE TABLE t; START TRANSACTION; SELECT 'CREATE TABLE x'";
    expect(paidOf(free, { mysql: true }).filter(Boolean)).toEqual([]);
  });

  it("finds paid statements anywhere in a T-SQL batch", () => {
    expect(paidOf("SELECT 1\nCREATE TABLE t (id int)", { tsql: true })).toEqual([objects]);
    expect(paidOf("IF 1 = 1 GRANT SELECT ON t TO bob", { tsql: true })).toEqual([users]);
    expect(paidOf("UPDATE t SET name = 'create' WHERE id = 1", { tsql: true })).toEqual([undefined]);
  });

  it("works for Oracle PL/SQL units", () => {
    expect(paidOf("CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END;\n/", { oracle: true })).toEqual([objects]);
    expect(paidOf("BEGIN UPDATE t SET a = 1 WHERE id = 2; END;", { oracle: true })).toEqual([undefined]);
  });
});

describe("paid MongoDB commands", () => {
  it("marks creating collections, views and indexes, and user management", () => {
    const paid = analyzeMongoShell(
      'db.createCollection("logs"); db.orders.createIndex({ at: 1 }); db.createUser({ user: "bob", pwd: "x", roles: [] }); db.runCommand({ create: "c" }); db.runCommand({ grantRolesToUser: "bob", roles: [] })',
    ).map((s) => s.paid);
    expect(paid).toEqual([objects, objects, users, objects, users]);
  });

  it("leaves data and drops free", () => {
    const paid = analyzeMongoShell('db.orders.insertOne({ a: 1 }); db.orders.find(); db.orders.drop(); db.orders.dropIndex("at_1")').map((s) => s.paid);
    expect(paid).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe("paid Redis commands", () => {
  it("marks ACL changes, snapshots and replication, but not keys", () => {
    const paid = analyzeRedis("ACL SETUSER bob on\nBGSAVE\nREPLICAOF host 6379\nSET k v\nACL LIST\nDEL k").map((s) => s.paid);
    expect(paid).toEqual([users, backup, replication, undefined, undefined, undefined]);
  });
});
