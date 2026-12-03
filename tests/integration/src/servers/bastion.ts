import { GenericContainer, Wait, type StartedNetwork, type StartedTestContainer } from "testcontainers";

export interface Bastion {
  host: string;
  port: number;
  user: string;
  password: string;
  /** Runs a shell command in the bastion, e.g. to drop every SSH connection. */
  exec(command: string): Promise<string>;
  /** The bastion's ed25519 host key fingerprint, as `ssh-keygen -lf` prints it (SHA256:…). */
  fingerprint(): Promise<string>;
  stop(): Promise<void>;
}

/**
 * An OpenSSH server on `network`, like a bastion host in front of a
 * database: user "tessera" logs in with `publicKey` or the password, and may
 * forward ports (to the other containers on the network).
 */
export async function startBastion(network: StartedNetwork, publicKey: string): Promise<Bastion> {
  const password = "tessera-ssh";
  const script = [
    "set -e",
    "apk add --no-cache openssh-server >/dev/null",
    "ssh-keygen -A >/dev/null",
    "adduser -D -s /bin/sh tessera",
    // A password also unlocks the account, which sshd needs for key logins too.
    `echo "tessera:${password}" | chpasswd`,
    "mkdir -p /home/tessera/.ssh",
    'printf "%s\\n" "$PUBLIC_KEY" > /home/tessera/.ssh/authorized_keys',
    "chown -R tessera /home/tessera/.ssh && chmod 700 /home/tessera/.ssh && chmod 600 /home/tessera/.ssh/authorized_keys",
    "exec /usr/sbin/sshd -D -e -o AllowTcpForwarding=yes -o PasswordAuthentication=yes",
  ].join("\n");
  const container: StartedTestContainer = await new GenericContainer("alpine:3.22")
    .withNetwork(network)
    .withEnvironment({ PUBLIC_KEY: publicKey })
    .withCommand(["sh", "-c", script])
    .withExposedPorts(22)
    .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
    .withStartupTimeout(120_000)
    .start();
  const exec = async (command: string) => (await container.exec(["sh", "-c", command])).output;
  return {
    host: container.getHost(),
    port: container.getMappedPort(22),
    user: "tessera",
    password,
    exec,
    fingerprint: async () => /SHA256:\S+/.exec(await exec("ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub"))?.[0] ?? "",
    stop: async () => {
      await container.stop();
    },
  };
}
