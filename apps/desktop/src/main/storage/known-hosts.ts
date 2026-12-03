import { rename } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { TesseraError, type HostKeyInfo } from "@tessera/core";
import type { HostKey } from "@tessera/ssh";
import { fileStamp, readFileIfExists, writeFileAtomic } from "./files";

export const KNOWN_HOSTS_FILE = "known-hosts.json";

const knownHostsSchema = z.object({
  version: z.literal(1),
  /** "[host]:port" -> the key the user trusted. */
  hosts: z.record(z.string(), z.object({ type: z.string(), key: z.string(), trustedAt: z.string() })),
});

type Hosts = z.infer<typeof knownHostsSchema>["hosts"];

const hostId = (host: string, port: number): string => `[${host.toLowerCase()}]:${port}`;
const label = (host: string, port: number): string => (port === 22 ? host : `${host} (port ${port})`);

/**
 * SSH servers whose host keys the user has trusted, in `known-hosts.json`.
 * Like OpenSSH's known_hosts, it's how Tessera knows it's talking to the
 * same server as before: a new server needs the user's OK, and a server
 * whose key changed is refused until the user trusts the new key.
 *
 * Only a key a server actually offered can be trusted (`trust` checks it
 * against the ones `verify` refused), so the UI can't trust a key nobody saw.
 */
export class KnownHosts {
  private readonly offered = new Map<string, HostKey>();
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly path: string,
    private hosts: Hosts,
    private readonly now: () => Date,
    readonly warning: string | undefined,
  ) {}

  static async open({ dir, now = () => new Date() }: { dir: string; now?: () => Date }): Promise<KnownHosts> {
    const path = join(dir, KNOWN_HOSTS_FILE);
    const text = await readFileIfExists(path);
    if (text === undefined) return new KnownHosts(path, {}, now, undefined);
    let parsed;
    try {
      parsed = knownHostsSchema.safeParse(JSON.parse(text));
    } catch {
      parsed = undefined;
    }
    if (!parsed?.success) {
      await rename(path, join(dir, `known-hosts.damaged-${fileStamp(now())}.json`));
      return new KnownHosts(path, {}, now, "The list of trusted SSH servers couldn't be read and was set aside. Tessera will ask again before trusting each server.");
    }
    return new KnownHosts(path, parsed.data.hosts, now, undefined);
  }

  /** For `openTunnel`: accepts a trusted key, otherwise throws `host-key-unknown` or `host-key-changed`. */
  readonly verify = (key: HostKey): void => {
    const id = hostId(key.host, key.port);
    const trusted = this.hosts[id];
    if (trusted?.key === key.key) return;
    this.offered.set(id, key);
    const hostKey: HostKeyInfo = { host: key.host, port: key.port, type: key.type, fingerprint: key.fingerprint };
    const where = label(key.host, key.port);
    if (!trusted) {
      throw new TesseraError("host-key-unknown", `Tessera hasn't connected to the SSH server ${where} before. Check its key fingerprint before trusting it.`, {
        detail: `${key.type} ${key.fingerprint}`,
        hostKey,
      });
    }
    throw new TesseraError(
      "host-key-changed",
      `The SSH server ${where} has a different key from last time. That happens when a server is reinstalled, but it can also mean someone is intercepting the connection. Check with the server's administrator before trusting the new key.`,
      { detail: `Now: ${key.type} ${key.fingerprint}`, hostKey },
    );
  };

  /** Trusts the key `info` describes, which a server must have offered since Tessera started. */
  trust(info: HostKeyInfo): Promise<void> {
    const id = hostId(info.host, info.port);
    const key = this.offered.get(id);
    if (!key || key.fingerprint !== info.fingerprint) {
      return Promise.reject(new TesseraError("invalid-input", "That isn't the key the server offered. Connect again to see its current key."));
    }
    const run = async () => {
      const hosts = { ...this.hosts, [id]: { type: key.type, key: key.key, trustedAt: this.now().toISOString() } };
      await writeFileAtomic(this.path, `${JSON.stringify({ version: 1, hosts }, null, 2)}\n`);
      this.hosts = hosts;
      this.offered.delete(id);
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
