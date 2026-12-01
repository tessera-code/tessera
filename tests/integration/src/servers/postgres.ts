import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import type { ConnectionConfig } from "@tessera/core";
import { dockerAvailable } from "../containers.js";

export interface PostgresServer {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  /** Adapter settings for this server; pass another port to point at nothing. */
  config(overrides?: { port?: number; options?: ConnectionConfig["options"] }): ConnectionConfig;
  stop(): Promise<void>;
}

/**
 * Where Postgres tests run: an existing server given as
 * TESSERA_TEST_POSTGRES_URL (e.g. postgres://user:password@localhost:5432/dbname),
 * otherwise a fresh container. The URL's user must be allowed to create
 * tables and databases.
 */
export const postgresUrl = process.env["TESSERA_TEST_POSTGRES_URL"];

/** Whether Postgres tests can run here. */
export async function postgresAvailable(): Promise<boolean> {
  return postgresUrl ? true : dockerAvailable();
}

export async function startPostgres(): Promise<PostgresServer> {
  let container: StartedTestContainer | undefined;
  let server: Omit<PostgresServer, "config" | "stop">;

  if (postgresUrl) {
    const u = new URL(postgresUrl);
    server = {
      host: u.hostname,
      port: Number(u.port || 5432),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: u.pathname.slice(1) || "postgres",
    };
  } else {
    container = await new GenericContainer("postgres:18-alpine")
      .withEnvironment({ POSTGRES_USER: "tessera", POSTGRES_PASSWORD: "tessera-test", POSTGRES_DB: "tessera" })
      .withExposedPorts(5432)
      // The image's entrypoint starts the server twice (once to initialise, then for real).
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start();
    server = { host: container.getHost(), port: container.getMappedPort(5432), user: "tessera", password: "tessera-test", database: "tessera" };
  }

  return {
    ...server,
    config: ({ port = server.port, options = {} } = {}) => ({
      id: "00000000-0000-4000-8000-000000000002",
      name: "Integration (postgres)",
      engine: "postgres",
      options: { host: server.host, port, user: server.user, database: server.database, sslMode: "disable", ...options },
      readOnly: false,
    }),
    stop: async () => {
      await container?.stop();
    },
  };
}
