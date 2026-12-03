import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TesseraError } from "@tessera/core";
import { fingerprintOf, hostKeyOf } from "@tessera/ssh";
import { KNOWN_HOSTS_FILE, KnownHosts } from "./known-hosts";
import { tempDir } from "./test-helpers";

let dir: string;
let cleanup: () => Promise<void>;
beforeEach(async () => ({ dir, cleanup } = await tempDir()));
afterEach(() => cleanup());

/** A made-up ed25519 host key blob: the algorithm name, then key bytes. */
function blob(seed: number): Buffer {
  const type = Buffer.from("ssh-ed25519");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(type.length);
  return Buffer.concat([head, type, Buffer.alloc(36, seed)]);
}

function refusal(known: KnownHosts, key = hostKeyOf("Bastion.example.com", 22, blob(1))): TesseraError {
  try {
    known.verify(key);
  } catch (err) {
    return err as TesseraError;
  }
  throw new Error("expected the key to be refused");
}

describe("KnownHosts", () => {
  it("refuses a new server's key until the user trusts it, and remembers it", async () => {
    const known = await KnownHosts.open({ dir });
    const err = refusal(known);
    expect(err.code).toBe("host-key-unknown");
    expect(err.message).toBe("Tessera hasn't connected to the SSH server Bastion.example.com before. Check its key fingerprint before trusting it.");
    expect(err.hostKey).toEqual({ host: "Bastion.example.com", port: 22, type: "ssh-ed25519", fingerprint: fingerprintOf(blob(1)) });

    await known.trust(err.hostKey!);
    expect(() => known.verify(hostKeyOf("Bastion.example.com", 22, blob(1)))).not.toThrow();
    // Host names compare without case; the port is part of the server's identity.
    const reopened = await KnownHosts.open({ dir });
    expect(() => reopened.verify(hostKeyOf("bastion.example.com", 22, blob(1)))).not.toThrow();
    expect(refusal(reopened, hostKeyOf("bastion.example.com", 2222, blob(1))).code).toBe("host-key-unknown");
  });

  it("refuses a changed key loudly, and trusts the new one only when asked", async () => {
    const known = await KnownHosts.open({ dir });
    await known.trust(refusal(known).hostKey!);
    const changed = refusal(known, hostKeyOf("bastion.example.com", 22, blob(2)));
    expect(changed.code).toBe("host-key-changed");
    expect(changed.message).toMatch(/different key from last time.*intercepting/);
    await known.trust(changed.hostKey!);
    expect(() => known.verify(hostKeyOf("bastion.example.com", 22, blob(2)))).not.toThrow();
    expect(refusal(known, hostKeyOf("bastion.example.com", 22, blob(1))).code).toBe("host-key-changed");
  });

  it("only trusts a key a server offered", async () => {
    const known = await KnownHosts.open({ dir });
    const made_up = { host: "bastion.example.com", port: 22, type: "ssh-ed25519", fingerprint: fingerprintOf(blob(9)) };
    await expect(known.trust(made_up)).rejects.toMatchObject({ code: "invalid-input" });
    const offered = refusal(known).hostKey!;
    await expect(known.trust({ ...offered, fingerprint: made_up.fingerprint })).rejects.toMatchObject({ code: "invalid-input" });
    expect(await readdir(dir)).toEqual([]);
  });

  it("sets a damaged file aside", async () => {
    await writeFile(join(dir, KNOWN_HOSTS_FILE), "{ not json");
    const known = await KnownHosts.open({ dir, now: () => new Date("2026-12-03T10:00:00Z") });
    expect(known.warning).toMatch(/couldn't be read/);
    expect(await readdir(dir)).toEqual(["known-hosts.damaged-2026-12-03T10-00-00-000Z.json"]);
    await known.trust(refusal(known).hostKey!);
    expect(JSON.parse(await readFile(join(dir, KNOWN_HOSTS_FILE), "utf8"))).toMatchObject({ version: 1, hosts: { "[bastion.example.com]:22": { type: "ssh-ed25519" } } });
  });
});
