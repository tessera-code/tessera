import { readFile } from "node:fs/promises";
import net from "node:net";
import { Client, utils, type ClientChannel, type ConnectConfig } from "ssh2";
import { fromNetworkError, TesseraError, type Endpoint } from "@tessera/core";
import { hostKeyOf, type HostKey } from "./host-key.js";

/** How to log in to the SSH server: with a password, or a private key (and its passphrase). */
export interface SshLogin {
  host: string;
  port: number;
  username: string;
  password?: string;
  /** The private key file's contents, as `loadPrivateKey` returns them. Used instead of the password. */
  privateKey?: Buffer;
  passphrase?: string;
}

export interface TunnelOptions {
  login: SshLogin;
  /** The database server, as the SSH server sees it. */
  target: Endpoint;
  /**
   * Called with the server's host key each time the tunnel logs in, before
   * any password or key is sent. Throw (typically `host-key-unknown` or
   * `host-key-changed`) to refuse it; that error is what connecting fails with.
   */
  verifyHostKey(key: HostKey): void | Promise<void>;
  /** How long logging in may take. Defaults to 20 seconds. */
  readyTimeoutMs?: number;
  /** How often to check that the SSH connection is alive; 3 missed answers close it. Defaults to 15 seconds. */
  keepaliveIntervalMs?: number;
}

/** A local port forwarded to the target through the SSH server. */
export interface SshTunnel {
  /** Where to connect: 127.0.0.1 and a free port. */
  readonly local: Endpoint;
  /**
   * Why the tunnel couldn't log in again after its SSH connection dropped,
   * until a login succeeds. Database errors seen meanwhile are really this.
   */
  problem(): TesseraError | undefined;
  close(): Promise<void>;
}

/**
 * Logs in to the SSH server, checks that it can reach the target, and
 * listens on a local port that forwards each connection to the target.
 *
 * If the SSH connection drops (the network changes, the server restarts),
 * the next database connection through the tunnel logs in again, so a
 * session survives as long as its database driver reconnects.
 */
export async function openTunnel(options: TunnelOptions): Promise<SshTunnel> {
  const tunnel = new Tunnel(options);
  try {
    await tunnel.start();
  } catch (err) {
    await tunnel.close();
    throw err;
  }
  return tunnel;
}

/**
 * Reads a private key file for `SshLogin.privateKey`, checking it can be
 * used, so a missing file, a public key or a wrong passphrase gets a clear
 * error before connecting.
 */
export async function loadPrivateKey(path: string, passphrase?: string): Promise<Buffer> {
  let data: Buffer;
  try {
    data = await readFile(path);
  } catch (err) {
    throw new TesseraError("invalid-input", `Couldn't read the private key file ${path}.`, { detail: err instanceof Error ? err.message : String(err) });
  }
  const parsed = utils.parseKey(data, passphrase) as ReturnType<typeof utils.parseKey> | ReturnType<typeof utils.parseKey>[];
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (key === undefined || key instanceof Error) {
    const message = key?.message ?? "No key found";
    if (/no passphrase given/i.test(message)) {
      throw new TesseraError("ssh-auth-failed", "The private key is protected by a passphrase. Enter it with the SSH settings.");
    }
    if (passphrase && /passphrase|decrypt/i.test(message)) throw new TesseraError("ssh-auth-failed", "The private key's passphrase is wrong.", { detail: message });
    throw new TesseraError("invalid-input", `${path} isn't a private key Tessera can read. Use an OpenSSH, PEM or PuTTY (.ppk) private key.`, { detail: message });
  }
  if (!key.isPrivateKey()) throw new TesseraError("invalid-input", `${path} is a public key. Choose the private key: usually the same file name without .pub.`);
  return data;
}

class Tunnel implements SshTunnel {
  local: Endpoint = { host: "127.0.0.1", port: 0 };
  private readonly server = net.createServer((socket) => this.forward(socket));
  private readonly sockets = new Set<net.Socket>();
  private client: Client | undefined;
  private connecting: Promise<Client> | undefined;
  private lastProblem: TesseraError | undefined;
  private closed = false;

  constructor(private readonly options: TunnelOptions) {}

  async start(): Promise<void> {
    const client = await this.ssh();
    // Open (and close) one connection to the target now, so a target the SSH
    // server can't reach fails here with a clear message, not later as a
    // database connection that closes for no visible reason.
    const channel = await this.open(client, 0);
    channel.close();
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    this.local = { host: "127.0.0.1", port: (this.server.address() as net.AddressInfo).port };
  }

  problem(): TesseraError | undefined {
    return this.lastProblem;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => (this.server.listening ? this.server.close(() => resolve()) : resolve()));
    this.client?.end();
    this.client = undefined;
  }

  /** The SSH connection: the current one, or a new login when there is none (first use, or it dropped). */
  private ssh(): Promise<Client> {
    if (this.client) return Promise.resolve(this.client);
    this.connecting ??= login(this.options)
      .then(
        (client) => {
          this.lastProblem = undefined;
          if (this.closed) {
            client.end();
            throw new TesseraError("cancelled", "The SSH tunnel was closed.");
          }
          this.client = client;
          client.on("close", () => {
            if (this.client === client) this.client = undefined;
          });
          return client;
        },
        (err: unknown) => {
          if (err instanceof TesseraError) this.lastProblem = err;
          throw err;
        },
      )
      .finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  private open(client: Client, sourcePort: number): Promise<ClientChannel> {
    const { target, login } = this.options;
    return new Promise((resolve, reject) => {
      client.forwardOut("127.0.0.1", sourcePort, target.host, target.port, (err, channel) => {
        if (!err) return resolve(channel);
        const where = `${target.host}:${target.port}`;
        if (/prohibited/i.test(err.message)) {
          reject(
            new TesseraError("permission-denied", `The SSH server ${login.host} doesn't allow port forwarding, so it can't reach ${where}. Ask its administrator to allow TCP forwarding.`, {
              detail: err.message,
            }),
          );
        } else {
          reject(
            new TesseraError("unreachable", `The SSH server ${login.host} couldn't reach ${where}. Check the database's host and port as the SSH server sees them.`, {
              detail: err.message,
            }),
          );
        }
      });
    });
  }

  private forward(socket: net.Socket): void {
    if (this.closed) return void socket.destroy();
    this.sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => this.sockets.delete(socket));
    // The socket buffers what the driver sends until it is piped.
    this.ssh()
      .then((client) => this.open(client, socket.remotePort ?? 0))
      .then(
        (channel) => {
          if (socket.destroyed) return void channel.close();
          channel.on("error", () => undefined);
          channel.on("close", () => socket.destroy());
          socket.on("close", () => channel.close());
          socket.pipe(channel).pipe(socket);
        },
        () => socket.destroy(),
      );
  }
}

function login(options: TunnelOptions): Promise<Client> {
  const { login: l } = options;
  return new Promise((resolve, reject) => {
    const client = new Client();
    let refused: unknown;
    const config: ConnectConfig = {
      host: l.host,
      port: l.port,
      username: l.username,
      readyTimeout: options.readyTimeoutMs ?? 20_000,
      keepaliveInterval: options.keepaliveIntervalMs ?? 15_000,
      keepaliveCountMax: 3,
      hostVerifier: (blob: Buffer, verify: (valid: boolean) => void) => {
        Promise.resolve()
          .then(() => options.verifyHostKey(hostKeyOf(l.host, l.port, blob)))
          .then(
            () => verify(true),
            (err: unknown) => {
              refused = err;
              verify(false);
            },
          );
      },
      ...(l.privateKey ? { privateKey: l.privateKey, ...(l.passphrase ? { passphrase: l.passphrase } : {}) } : {}),
      ...(!l.privateKey && l.password !== undefined ? { password: l.password, tryKeyboard: true } : {}),
    };
    // Servers that take passwords only as keyboard-interactive prompts.
    client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) => finish(prompts.map(() => l.password ?? "")));
    const fail = (err: unknown) => {
      client.removeAllListeners();
      client.on("error", () => undefined);
      client.end();
      reject(refused ?? loginError(err, l));
    };
    const closed = () => fail(new Error("The SSH server closed the connection while logging in."));
    client.once("error", fail);
    client.once("close", closed);
    client.once("ready", () => {
      client.off("error", fail);
      client.off("close", closed);
      // Errors after logging in end the connection ("close" follows); the tunnel logs in again when needed.
      client.on("error", () => undefined);
      resolve(client);
    });
    client.connect(config);
  });
}

function loginError(err: unknown, l: SshLogin): TesseraError {
  const level = (err as { level?: unknown } | undefined)?.level;
  const detail = err instanceof Error ? err.message : String(err);
  const server = `${l.host}:${l.port}`;
  if (level === "client-authentication") {
    const what = l.privateKey ? "private key" : l.password !== undefined ? "password" : "login without a password or key";
    return new TesseraError("ssh-auth-failed", `The SSH server ${l.host} didn't accept the ${what} for ${l.username}.`, { detail });
  }
  if (level === "client-timeout") return new TesseraError("timeout", `Logging in to the SSH server ${server} timed out.`, { detail });
  return (
    fromNetworkError(err, `the SSH server ${server}`) ??
    new TesseraError("unreachable", `Couldn't connect to the SSH server ${server}.`, { detail })
  );
}
