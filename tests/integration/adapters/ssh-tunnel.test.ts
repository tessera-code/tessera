import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { utils } from "ssh2";
import { GenericContainer, Network, Wait, type StartedNetwork, type StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import postgres from "@tessera/adapter-postgres";
import { TesseraError, type ConnectionConfig, type DatabaseAdapter } from "@tessera/core";
import { loadPrivateKey, openTunnel, type HostKey, type SshLogin, type SshTunnel, type TunnelOptions } from "@tessera/ssh";
import { dockerAvailable } from "../src/containers.js";
import { startBastion, type Bastion } from "../src/servers/bastion.js";

// SSH tunnels (#24): Postgres that only a bastion host can reach, as in
// production setups. The database has no published port; the only way in
// is through the bastion's SSH server.
const docker = await dockerAvailable();

describe.skipIf(!docker)("SSH tunnel to Postgres behind a bastion", () => {
  let network: StartedNetwork;
  let db: StartedTestContainer;
  let bastion: Bastion;
  let dir: string;
  let keyPath: string;
  const key = utils.generateKeyPairSync("ed25519");
  const tunnels: SshTunnel[] = [];
  const adapters: DatabaseAdapter[] = [];

  // As the bastion sees the database: by its name on the Docker network.
  const config: ConnectionConfig = {
    id: "00000000-0000-4000-8000-000000000024",
    name: "Behind a bastion",
    engine: "postgres",
    options: { host: "db", port: 5432, user: "tessera", database: "tessera", sslMode: "disable" },
    readOnly: false,
  };

  beforeAll(async () => {
    network = await new Network().start();
    [db, bastion] = await Promise.all([
      new GenericContainer("postgres:18-alpine")
        .withNetwork(network)
        .withNetworkAliases("db")
        .withEnvironment({ POSTGRES_USER: "tessera", POSTGRES_PASSWORD: "tessera-test", POSTGRES_DB: "tessera" })
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start(),
      startBastion(network, key.public),
    ]);
    dir = await mkdtemp(join(tmpdir(), "tessera-ssh-it-"));
    keyPath = join(dir, "id_ed25519");
    await writeFile(keyPath, key.private, { mode: 0o600 });
  });

  afterEach(async () => {
    await Promise.all(adapters.splice(0).map((a) => a.disconnect().catch(() => undefined)));
    await Promise.all(tunnels.splice(0).map((t) => t.close()));
  });

  afterAll(async () => {
    await bastion?.stop();
    await db?.stop();
    await network?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const seen: HostKey[] = [];
  const options = (login: Partial<SshLogin>, rest: Partial<TunnelOptions> = {}): TunnelOptions => ({
    login: { host: bastion.host, port: bastion.port, username: bastion.user, ...login },
    target: postgres.tunnelTarget!(config),
    verifyHostKey: (k) => void seen.push(k),
    ...rest,
  });
  const open = async (o: TunnelOptions) => {
    const t = await openTunnel(o);
    tunnels.push(t);
    return t;
  };
  const connect = async (t: SshTunnel) => {
    const adapter = postgres.create();
    adapters.push(adapter);
    await adapter.connect(config, "tessera-test", { via: t.local });
    return adapter;
  };

  it("connects through the bastion with a key file", async () => {
    seen.length = 0;
    const tunnel = await open(options({ privateKey: await loadPrivateKey(keyPath) }));
    const adapter = await connect(tunnel);
    const result = await adapter.runQuery("SELECT current_database() AS db, inet_server_addr() IS NOT NULL AS remote");
    expect(result.results[0]?.records).toEqual([{ db: "tessera", remote: true }]);
    expect((await adapter.listNamespaces()).map((n) => n.path.at(-1))).toContain("tessera");
    // The host key the tunnel checked is the bastion's, with OpenSSH's fingerprint.
    expect(seen[0]).toMatchObject({ type: "ssh-ed25519", fingerprint: await bastion.fingerprint() });
  });

  it("logs in with a password, and explains a wrong one", async () => {
    const tunnel = await open(options({ password: bastion.password }));
    await (await connect(tunnel)).ping();
    const err = await openTunnel(options({ password: "wrong" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TesseraError);
    expect(err).toMatchObject({ code: "ssh-auth-failed", message: `The SSH server ${bastion.host} didn't accept the password for tessera.` });
  });

  it("refuses an untrusted host key before logging in", async () => {
    const refusal = new TesseraError("host-key-unknown", "Not trusted.");
    await expect(openTunnel(options({ password: bastion.password }, { verifyHostKey: () => Promise.reject(refusal) }))).rejects.toBe(refusal);
  });

  it("says when the bastion can't reach the database", async () => {
    const err = await openTunnel({ ...options({ password: bastion.password }), target: { host: "db", port: 5999 } }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "unreachable", message: `The SSH server ${bastion.host} couldn't reach db:5999. Check the database's host and port as the SSH server sees them.` });
  });

  it("logs in again after the bastion drops the SSH connection", async () => {
    seen.length = 0;
    const tunnel = await open(options({ privateKey: await loadPrivateKey(keyPath) }));
    const adapter = await connect(tunnel);
    await adapter.ping();
    // Ends every SSH session (OpenSSH 9.8+ runs each in an "sshd-session" process); sshd itself keeps running.
    await bastion.exec("pkill -f sshd-session || pkill -f 'sshd: tessera'");
    // The pooled connection died with the session; the next one goes through a new SSH login.
    let ok = false;
    for (let attempt = 0; attempt < 5 && !ok; attempt++) {
      ok = await adapter.ping().then(
        () => true,
        () => new Promise((r) => setTimeout(r, 200)).then(() => false),
      );
    }
    expect(ok).toBe(true);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(tunnel.problem()).toBeUndefined();
  });
});
