import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server, utils, type Connection } from "ssh2";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TesseraError } from "@tessera/core";
import { fingerprintOf, hostKeyOf, loadPrivateKey, openTunnel, type HostKey, type SshTunnel, type TunnelOptions } from "./index.js";

/**
 * A real SSH server (ssh2's) in this process: it accepts user "alice" with
 * password "secret" or `userKey`, and forwards to any local port.
 */
const hostKey = utils.generateKeyPairSync("ed25519");
const userKey = utils.generateKeyPairSync("ed25519");
const otherKey = utils.generateKeyPairSync("ed25519");
const allowed = utils.parseKey(userKey.public) as Exclude<ReturnType<typeof utils.parseKey>, Error>;
const hostBlob = (utils.parseKey(hostKey.public) as Exclude<ReturnType<typeof utils.parseKey>, Error>).getPublicSSH();

let sshPort = 0;
let echoPort = 0;
let authAttempts = 0;
const connections = new Set<Connection>();
const ssh = new Server({ hostKeys: [hostKey.private] }, (conn) => {
  connections.add(conn);
  conn.on("close", () => connections.delete(conn));
  conn.on("error", () => undefined);
  conn.on("authentication", (ctx) => {
    authAttempts++;
    if (ctx.username !== "alice") return ctx.reject();
    if (ctx.method === "password" && ctx.password === "secret") return ctx.accept();
    if (ctx.method === "publickey" && ctx.key.algo === allowed.type && ctx.key.data.equals(allowed.getPublicSSH())) {
      if (ctx.signature && allowed.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject();
      return ctx.accept();
    }
    ctx.reject(["password", "publickey"]);
  });
  conn.on("ready", () => {
    conn.on("tcpip", (accept, reject, info) => {
      // Like sshd: connect to the target first, and fail the channel if that fails.
      const target = net.connect(info.destPort, info.destIP);
      target.once("error", () => reject());
      target.once("connect", () => {
        const channel = accept();
        channel.on("error", () => undefined);
        target.pipe(channel).pipe(target);
        channel.on("close", () => target.destroy());
        target.on("close", () => channel.close());
      });
    });
  });
});
const echo = net.createServer((s) => s.pipe(s));

let dir: string;
const tunnels: SshTunnel[] = [];

beforeAll(async () => {
  await new Promise<void>((resolve) => ssh.listen(0, "127.0.0.1", () => resolve()));
  sshPort = (ssh.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", () => resolve()));
  echoPort = (echo.address() as net.AddressInfo).port;
  dir = await mkdtemp(join(tmpdir(), "tessera-ssh-"));
});

afterEach(async () => {
  await Promise.all(tunnels.splice(0).map((t) => t.close()));
});

afterAll(async () => {
  for (const c of connections) c.end();
  await new Promise((resolve) => ssh.close(resolve));
  await new Promise((resolve) => echo.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

const seen: HostKey[] = [];
function options(overrides: Partial<TunnelOptions["login"]> = {}, rest: Partial<TunnelOptions> = {}): TunnelOptions {
  return {
    login: { host: "127.0.0.1", port: sshPort, username: "alice", password: "secret", ...overrides },
    target: { host: "127.0.0.1", port: echoPort },
    verifyHostKey: (key) => void seen.push(key),
    readyTimeoutMs: 5000,
    ...rest,
  };
}

async function open(o: TunnelOptions): Promise<SshTunnel> {
  const t = await openTunnel(o);
  tunnels.push(t);
  return t;
}

/** Sends `text` through the tunnel and resolves to what comes back. */
function roundTrip(t: SshTunnel, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(t.local.port, t.local.host, () => s.write(text));
    let got = "";
    s.on("data", (d) => {
      got += d.toString();
      if (got.length >= text.length) {
        s.end();
        resolve(got);
      }
    });
    s.on("error", reject);
    s.on("close", () => (got.length < text.length ? reject(new Error(`closed after "${got}"`)) : undefined));
  });
}

async function failure(p: Promise<unknown>): Promise<TesseraError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(TesseraError);
  return err as TesseraError;
}

describe("SSH tunnel", () => {
  it("forwards a local port to the target, logging in with a password", async () => {
    seen.length = 0;
    const t = await open(options());
    expect(t.local.host).toBe("127.0.0.1");
    expect(await roundTrip(t, "hello")).toBe("hello");
    expect(await roundTrip(t, "again")).toBe("again");
    // The host key is checked on login, with the fingerprint ssh-keygen -l prints.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ host: "127.0.0.1", port: sshPort, type: "ssh-ed25519", fingerprint: fingerprintOf(hostBlob) });
    expect(seen[0]!.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });

  it("logs in with a private key file", async () => {
    const path = join(dir, "id_ed25519");
    await writeFile(path, userKey.private);
    const t = await open(options({ password: undefined, privateKey: await loadPrivateKey(path) }));
    expect(await roundTrip(t, "key")).toBe("key");
  });

  it("explains refused logins", async () => {
    const wrong = await failure(openTunnel(options({ password: "nope" })));
    expect(wrong.code).toBe("ssh-auth-failed");
    expect(wrong.message).toBe("The SSH server 127.0.0.1 didn't accept the password for alice.");

    const path = join(dir, "other");
    await writeFile(path, otherKey.private);
    const key = await failure(openTunnel(options({ password: undefined, privateKey: await loadPrivateKey(path) })));
    expect(key.message).toBe("The SSH server 127.0.0.1 didn't accept the private key for alice.");
  });

  it("sends no login to a host whose key is refused", async () => {
    authAttempts = 0;
    const refusal = new TesseraError("host-key-unknown", "Not trusted yet.");
    const err = await failure(openTunnel(options({}, { verifyHostKey: () => Promise.reject(refusal) })));
    expect(err).toBe(refusal);
    expect(authAttempts).toBe(0);
  });

  it("fails clearly when the SSH server or the target can't be reached", async () => {
    const closed = await freePort();
    const noSsh = await failure(openTunnel(options({ port: closed })));
    expect(noSsh.code).toBe("unreachable");
    expect(noSsh.message).toContain(`the SSH server 127.0.0.1:${closed}`);

    const noTarget = await failure(openTunnel({ ...options(), target: { host: "127.0.0.1", port: closed } }));
    expect(noTarget.code).toBe("unreachable");
    expect(noTarget.message).toBe(`The SSH server 127.0.0.1 couldn't reach 127.0.0.1:${closed}. Check the database's host and port as the SSH server sees them.`);
  });

  it("logs in again after the SSH connection drops", async () => {
    seen.length = 0;
    const t = await open(options());
    expect(await roundTrip(t, "before")).toBe("before");
    for (const c of connections) c.end();
    await waitFor(() => connections.size === 0);
    expect(await roundTrip(t, "after")).toBe("after");
    expect(seen).toHaveLength(2);
    expect(t.problem()).toBeUndefined();
  });

  it("remembers why logging in again failed", async () => {
    let trusted = true;
    const t = await open(options({}, { verifyHostKey: () => {
      if (!trusted) throw new TesseraError("host-key-changed", "The key changed.");
    } }));
    trusted = false;
    for (const c of connections) c.end();
    await waitFor(() => connections.size === 0);
    await expect(roundTrip(t, "x")).rejects.toThrow();
    expect(t.problem()?.code).toBe("host-key-changed");
    trusted = true;
    expect(await roundTrip(t, "ok")).toBe("ok");
    expect(t.problem()).toBeUndefined();
  });

  it("stops listening when closed", async () => {
    const t = await openTunnel(options());
    await t.close();
    await expect(roundTrip(t, "x")).rejects.toThrow();
  });
});

describe("private keys", () => {
  it("reads keys, and explains passphrases, public keys and missing files", async () => {
    const locked = utils.generateKeyPairSync("ed25519", { passphrase: "pass", cipher: "aes256-ctr", rounds: 16 });
    const path = join(dir, "locked");
    await writeFile(path, locked.private);
    expect((await failure(loadPrivateKey(path))).message).toBe("The private key is protected by a passphrase. Enter it with the SSH settings.");
    const wrong = await failure(loadPrivateKey(path, "wrong"));
    expect([wrong.code, wrong.message]).toEqual(["ssh-auth-failed", "The private key's passphrase is wrong."]);
    expect((await loadPrivateKey(path, "pass")).toString()).toBe(locked.private);

    const pub = join(dir, "id.pub");
    await writeFile(pub, userKey.public);
    expect((await failure(loadPrivateKey(pub))).message).toContain("is a public key");

    const junk = join(dir, "junk");
    await writeFile(junk, "not a key");
    expect((await failure(loadPrivateKey(junk))).code).toBe("invalid-input");
    expect((await failure(loadPrivateKey(join(dir, "missing")))).message).toContain("Couldn't read the private key file");
  });

  it("describes a host key blob", () => {
    expect(hostKeyOf("h", 22, hostBlob)).toEqual({ host: "h", port: 22, type: "ssh-ed25519", fingerprint: fingerprintOf(hostBlob), key: hostBlob.toString("base64") });
    expect(hostKeyOf("h", 22, Buffer.from([1, 2])).type).toBe("unknown");
  });
});

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", () => resolve()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise((resolve) => s.close(resolve));
  return port;
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(check()).toBe(true);
}
