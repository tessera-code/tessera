import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import type { ConnectionConfig } from "@tessera/core";
import { dockerAvailable } from "../containers.js";

export type MysqlFlavor = "mysql" | "mariadb";

export interface MysqlServer {
  flavor: MysqlFlavor;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  config(overrides?: { port?: number; options?: ConnectionConfig["options"]; readOnly?: boolean }): ConnectionConfig;
  stop(): Promise<void>;
}

const IMAGES: Record<MysqlFlavor, { image: string; env: (password: string, database: string) => Record<string, string> }> = {
  mysql: { image: "mysql:8.4", env: (password, database) => ({ MYSQL_ROOT_PASSWORD: password, MYSQL_DATABASE: database }) },
  mariadb: { image: "mariadb:11.8", env: (password, database) => ({ MARIADB_ROOT_PASSWORD: password, MARIADB_DATABASE: database }) },
};

/**
 * Where MySQL / MariaDB tests run: an existing server given as
 * TESSERA_TEST_MYSQL_URL / TESSERA_TEST_MARIADB_URL (e.g.
 * mysql://root:password@localhost:3306/tessera), otherwise a fresh container.
 * The URL's user must be allowed to create tables in its database.
 */
const urlFor = (flavor: MysqlFlavor) => process.env[flavor === "mysql" ? "TESSERA_TEST_MYSQL_URL" : "TESSERA_TEST_MARIADB_URL"];

export async function mysqlAvailable(flavor: MysqlFlavor): Promise<boolean> {
  return urlFor(flavor) ? true : dockerAvailable();
}

export async function startMysql(flavor: MysqlFlavor): Promise<MysqlServer> {
  let container: StartedTestContainer | undefined;
  let server: Pick<MysqlServer, "host" | "port" | "user" | "password" | "database">;
  const url = urlFor(flavor);

  if (url) {
    const u = new URL(url);
    server = {
      host: u.hostname,
      port: Number(u.port || 3306),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: u.pathname.slice(1) || "tessera",
    };
  } else {
    const { image, env } = IMAGES[flavor];
    container = await new GenericContainer(image)
      .withEnvironment(env("tessera-test", "tessera"))
      .withExposedPorts(3306)
      // Both images start a temporary server (port 0) to initialise, then the real one on 3306.
      .withWaitStrategy(Wait.forLogMessage(/port: 3306/))
      .withStartupTimeout(180_000)
      .start();
    server = { host: container.getHost(), port: container.getMappedPort(3306), user: "root", password: "tessera-test", database: "tessera" };
  }

  return {
    flavor,
    ...server,
    config: ({ port = server.port, options = {}, readOnly = false } = {}) => ({
      id: "00000000-0000-4000-8000-000000000003",
      name: `Integration (${flavor})`,
      engine: "mysql",
      options: { host: server.host, port, user: server.user, database: server.database, sslMode: "disable", ...options },
      readOnly,
    }),
    stop: async () => {
      await container?.stop();
    },
  };
}
