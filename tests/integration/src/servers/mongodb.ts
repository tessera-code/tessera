import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import type { ConnectionConfig } from "@tessera/core";
import { dockerAvailable } from "../containers.js";

export interface MongoServer {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  config(overrides?: { port?: number; options?: ConnectionConfig["options"]; readOnly?: boolean }): ConnectionConfig;
  stop(): Promise<void>;
}

/**
 * Where MongoDB tests run: an existing server given as TESSERA_TEST_MONGODB_URL
 * (e.g. mongodb://root:password@localhost:27017/tessera?authSource=admin),
 * otherwise a fresh container. The URL's user must be allowed to create and
 * drop collections in its database.
 */
const url = () => process.env["TESSERA_TEST_MONGODB_URL"];

export async function mongoAvailable(): Promise<boolean> {
  return url() ? true : dockerAvailable();
}

export async function startMongo(): Promise<MongoServer> {
  let container: StartedTestContainer | undefined;
  let server: Pick<MongoServer, "host" | "port" | "user" | "password" | "database"> & { authSource: string };
  const given = url();
  if (given) {
    const u = new URL(given);
    server = {
      host: u.hostname,
      port: Number(u.port || 27017),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: u.pathname.slice(1) || "tessera",
      authSource: u.searchParams.get("authSource") ?? "admin",
    };
  } else {
    container = await new GenericContainer("mongo:8.0")
      .withEnvironment({ MONGO_INITDB_ROOT_USERNAME: "root", MONGO_INITDB_ROOT_PASSWORD: "tessera-test" })
      .withExposedPorts(27017)
      // The image starts a temporary server to create the user, then the real one.
      .withWaitStrategy(Wait.forLogMessage(/Waiting for connections/, 2))
      .withStartupTimeout(180_000)
      .start();
    server = { host: container.getHost(), port: container.getMappedPort(27017), user: "root", password: "tessera-test", database: "tessera", authSource: "admin" };
  }
  return {
    ...server,
    config: ({ port = server.port, options = {}, readOnly = false } = {}) => ({
      id: "00000000-0000-4000-8000-000000000006",
      name: "Integration (mongodb)",
      engine: "mongodb",
      options: {
        host: server.host,
        port,
        database: server.database,
        user: server.user,
        authSource: server.authSource,
        sslMode: "disable",
        directConnection: true,
        ...options,
      },
      readOnly,
    }),
    stop: async () => {
      await container?.stop();
    },
  };
}
