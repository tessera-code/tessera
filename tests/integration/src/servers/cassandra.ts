import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import type { ConnectionConfig } from "@tessera/core";
import cassandraAdapter from "@tessera/adapter-cassandra";
import { dockerAvailable } from "../containers.js";

export interface CassandraServer {
  host: string;
  port: number;
  user: string;
  password: string;
  config(overrides?: { port?: number; options?: ConnectionConfig["options"]; readOnly?: boolean }): ConnectionConfig;
  stop(): Promise<void>;
}

/**
 * Where Cassandra tests run: an existing node given as
 * TESSERA_TEST_CASSANDRA_URL (e.g. cassandra://cassandra:cassandra@localhost:9042,
 * with user-defined functions enabled), otherwise a fresh Cassandra 5
 * container with password authentication and user-defined functions turned
 * on (the contract's slow query is one), and a small heap. Tests only use
 * the keyspace "tessera".
 */
const url = () => process.env["TESSERA_TEST_CASSANDRA_URL"];

export async function cassandraAvailable(): Promise<boolean> {
  return url() ? true : dockerAvailable();
}

/**
 * Turns on what the tests need in the image's cassandra.yaml, then starts
 * Cassandra as the image does. Both spellings of each setting are covered
 * (Cassandra 4.1 renamed them, and 5.0 nests the authenticator's class).
 */
const CONFIGURE = [
  "set -e",
  "f=/etc/cassandra/cassandra.yaml",
  `sed -i -E 's/^(user_defined_functions_enabled|enable_user_defined_functions):.*/\\1: true/' "$f"`,
  // A function call that runs long (slow CI machines) is only logged, rather than stopping the node.
  `sed -i -E 's/^(user_function_timeout_policy):.*/\\1: ignore/' "$f"`,
  `sed -i -E 's/^authenticator: *AllowAllAuthenticator/authenticator: PasswordAuthenticator/; s/org\\.apache\\.cassandra\\.auth\\.AllowAllAuthenticator/org.apache.cassandra.auth.PasswordAuthenticator/' "$f"`,
  `grep -Eq '^(user_defined_functions_enabled|enable_user_defined_functions): true' "$f"`,
  "exec docker-entrypoint.sh cassandra -f",
].join("\n");

export async function startCassandra(): Promise<CassandraServer> {
  let container: StartedTestContainer | undefined;
  let server: Pick<CassandraServer, "host" | "port" | "user" | "password">;
  const given = url();
  if (given) {
    const u = new URL(given);
    server = { host: u.hostname, port: Number(u.port || 9042), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
  } else {
    container = await new GenericContainer("cassandra:5.0")
      .withEntrypoint(["sh", "-c", CONFIGURE])
      .withEnvironment({
        MAX_HEAP_SIZE: "768M",
        HEAP_NEWSIZE: "128M",
        // A single node needn't wait for others to gossip with.
        JVM_EXTRA_OPTS: "-Dcassandra.skip_wait_for_gossip_to_settle=0 -Dcassandra.initial_token=0",
      })
      .withExposedPorts(9042)
      .withWaitStrategy(Wait.forLogMessage(/Starting listening for CQL clients|Startup complete/))
      .withStartupTimeout(240_000)
      .start();
    server = { host: container.getHost(), port: container.getMappedPort(9042), user: "cassandra", password: "cassandra" };
  }
  const make = ({ port = server.port, options = {}, readOnly = false }: { port?: number; options?: ConnectionConfig["options"]; readOnly?: boolean } = {}): ConnectionConfig => ({
    id: "00000000-0000-4000-8000-000000000010",
    name: "Integration (cassandra)",
    engine: "cassandra",
    options: { host: server.host, port, ...(server.user ? { user: server.user } : {}), ...options },
    readOnly,
  });
  if (container) await waitForLogin(make(), server.password);
  return {
    ...server,
    config: make,
    stop: async () => {
      await container?.stop();
    },
  };
}

/**
 * Cassandra makes its default superuser some seconds after it starts
 * listening, so signing in fails until then.
 */
async function waitForLogin(config: ConnectionConfig, password: string): Promise<void> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const adapter = cassandraAdapter.create();
    try {
      await adapter.connect(config, password);
      await adapter.disconnect();
      return;
    } catch (err) {
      await adapter.disconnect();
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}
