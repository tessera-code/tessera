import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import type { ConnectionConfig } from "@tessera/core";
import { dockerAvailable } from "../containers.js";

export interface RedisServer {
  host: string;
  port: number;
  user: string;
  password: string;
  config(overrides?: { port?: number; options?: ConnectionConfig["options"]; readOnly?: boolean }): ConnectionConfig;
  stop(): Promise<void>;
}

/**
 * Where Redis tests run: an existing server given as TESSERA_TEST_REDIS_URL
 * (e.g. redis://tessera:password@localhost:6379), otherwise a fresh Redis 8
 * container (which includes the query engine the contract's FT.SEARCH needs),
 * with an access-list user `tessera`. Tests only touch keys starting with
 * "tessera_", in databases 0 and 1.
 */
const url = () => process.env["TESSERA_TEST_REDIS_URL"];

export async function redisAvailable(): Promise<boolean> {
  return url() ? true : dockerAvailable();
}

export async function startRedis(): Promise<RedisServer> {
  let container: StartedTestContainer | undefined;
  let server: Pick<RedisServer, "host" | "port" | "user" | "password">;
  const given = url();
  if (given) {
    const u = new URL(given);
    server = { host: u.hostname, port: Number(u.port || 6379), user: decodeURIComponent(u.username) || "default", password: decodeURIComponent(u.password) };
  } else {
    const password = "tessera-test";
    container = await new GenericContainer("redis:8.2")
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
      .withStartupTimeout(120_000)
      .start();
    const created = await container.exec(["redis-cli", "ACL", "SETUSER", "tessera", "on", `>${password}`, "~*", "&*", "+@all"]);
    if (created.exitCode !== 0 || !created.output.includes("OK")) throw new Error(`Couldn't create the test user: ${created.output}`);
    server = { host: container.getHost(), port: container.getMappedPort(6379), user: "tessera", password };
  }
  return {
    ...server,
    config: ({ port = server.port, options = {}, readOnly = false } = {}) => ({
      id: "00000000-0000-4000-8000-000000000009",
      name: "Integration (redis)",
      engine: "redis",
      options: { host: server.host, port, user: server.user, ...options },
      readOnly,
    }),
    stop: async () => {
      await container?.stop();
    },
  };
}
