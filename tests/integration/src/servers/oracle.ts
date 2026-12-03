import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import type { ConnectionConfig } from "@tessera/core";
import { dockerAvailable } from "../containers.js";

export interface OracleServer {
  host: string;
  port: number;
  serviceName: string;
  user: string;
  password: string;
  /** The user's schema: its name in upper case. */
  schema: string;
  config(overrides?: { port?: number; options?: ConnectionConfig["options"]; readOnly?: boolean }): ConnectionConfig;
  stop(): Promise<void>;
}

/**
 * Where Oracle tests run: an existing database given as
 * TESSERA_TEST_ORACLE_URL (e.g. oracle://tessera:password@localhost:1521/FREEPDB1),
 * otherwise a fresh Oracle Database Free container (gvenzl/oracle-free, the
 * image Testcontainers uses), with a user that can create tables and views.
 */
const url = () => process.env["TESSERA_TEST_ORACLE_URL"];

export async function oracleAvailable(): Promise<boolean> {
  return url() ? true : dockerAvailable();
}

export async function startOracle(): Promise<OracleServer> {
  let container: StartedTestContainer | undefined;
  let server: Pick<OracleServer, "host" | "port" | "serviceName" | "user" | "password">;
  const given = url();
  if (given) {
    const u = new URL(given);
    server = {
      host: u.hostname,
      port: Number(u.port || 1521),
      serviceName: u.pathname.slice(1) || "FREEPDB1",
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
    };
  } else {
    const password = "tessera-test";
    container = await new GenericContainer("gvenzl/oracle-free:23-slim-faststart")
      .withEnvironment({ ORACLE_PASSWORD: password, APP_USER: "tessera", APP_USER_PASSWORD: password })
      .withExposedPorts(1521)
      .withWaitStrategy(Wait.forLogMessage(/DATABASE IS READY TO USE!/))
      .withStartupTimeout(300_000)
      .start();
    server = { host: container.getHost(), port: container.getMappedPort(1521), serviceName: "FREEPDB1", user: "tessera", password };
  }

  const config: OracleServer["config"] = ({ port = server.port, options = {}, readOnly = false } = {}) => ({
    id: "00000000-0000-4000-8000-000000000008",
    name: "Integration (oracle)",
    engine: "oracle",
    options: { host: server.host, port, serviceName: server.serviceName, user: server.user, ...options },
    readOnly,
  });

  return {
    ...server,
    schema: server.user.toUpperCase(),
    config,
    stop: async () => {
      await container?.stop();
    },
  };
}
