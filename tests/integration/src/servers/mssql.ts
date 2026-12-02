import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import mssqlAdapter from "@tessera/adapter-mssql";
import type { ConnectionConfig } from "@tessera/core";
import { dockerAvailable } from "../containers.js";

export interface MssqlServer {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  config(overrides?: { port?: number; options?: ConnectionConfig["options"]; readOnly?: boolean; database?: string }): ConnectionConfig;
  stop(): Promise<void>;
}

/**
 * Where SQL Server tests run: an existing server given as
 * TESSERA_TEST_MSSQL_URL (e.g. mssql://sa:password@localhost:1433/tessera),
 * otherwise a fresh SQL Server 2022 container. The database is created if
 * it doesn't exist; the user must be allowed to create tables in it.
 */
const url = () => process.env["TESSERA_TEST_MSSQL_URL"];

export async function mssqlAvailable(): Promise<boolean> {
  return url() ? true : dockerAvailable();
}

export async function startMssql(): Promise<MssqlServer> {
  let container: StartedTestContainer | undefined;
  let server: Pick<MssqlServer, "host" | "port" | "user" | "password" | "database">;
  const given = url();
  if (given) {
    const u = new URL(given);
    server = {
      host: u.hostname,
      port: Number(u.port || 1433),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: u.pathname.slice(1) || "tessera",
    };
  } else {
    const password = "Tessera-test1!";
    container = await new GenericContainer("mcr.microsoft.com/mssql/server:2022-latest")
      .withEnvironment({ ACCEPT_EULA: "Y", MSSQL_SA_PASSWORD: password, MSSQL_PID: "Developer" })
      .withExposedPorts(1433)
      .withWaitStrategy(Wait.forLogMessage(/SQL Server is now ready for client connections/))
      .withStartupTimeout(240_000)
      .start();
    server = { host: container.getHost(), port: container.getMappedPort(1433), user: "sa", password, database: "tessera" };
  }

  const config: MssqlServer["config"] = ({ port = server.port, options = {}, readOnly = false, database = server.database } = {}) => ({
    id: "00000000-0000-4000-8000-000000000007",
    name: "Integration (mssql)",
    engine: "mssql",
    options: { host: server.host, port, database, user: server.user, sslMode: "require", ...options },
    readOnly,
  });

  // The server can say it's ready a moment before it accepts logins; retry briefly.
  const admin = mssqlAdapter.create();
  for (let attempt = 1; ; attempt++) {
    try {
      await admin.connect(config({ database: "master" }), server.password);
      break;
    } catch (err) {
      if (attempt >= 20) throw err;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  await admin.runQuery(`IF DB_ID(N'${server.database.replaceAll("'", "''")}') IS NULL CREATE DATABASE [${server.database.replaceAll("]", "]]")}]`);
  await admin.disconnect();

  return {
    ...server,
    config,
    stop: async () => {
      await container?.stop();
    },
  };
}
