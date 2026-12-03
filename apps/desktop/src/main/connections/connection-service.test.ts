import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionInput } from "../../shared/ipc";
import { SecretStorageUnavailableError, SecretStore } from "../storage/secret-store";
import { SETTINGS_FILE, SettingsReadOnlyError, SettingsStore } from "../storage/settings-store";
import { fakeCipher, tempDir } from "../storage/test-helpers";
import { changesConnection, ConnectionNotFoundError, ConnectionService, copyName, InvalidInputError } from "./connection-service";

let dir: string;
let cleanup: () => Promise<void>;

beforeEach(async () => ({ dir, cleanup } = await tempDir()));
afterEach(() => cleanup());

async function service(cipherOptions?: Parameters<typeof fakeCipher>[0]) {
  const settings = await SettingsStore.open({ dir });
  const secrets = await SecretStore.open({ dir, cipher: fakeCipher(cipherOptions) });
  return new ConnectionService(settings, secrets);
}

const input: ConnectionInput = {
  name: "Prod DB",
  engine: "postgres",
  options: { host: "db.example.com", port: 5432, database: "app", user: "admin" },
  readOnly: true,
  color: "#cc3333",
  password: "hunter2-very-secret",
};

async function allFilesText(): Promise<string> {
  const files = await readdir(dir);
  return (await Promise.all(files.map((f) => readFile(join(dir, f), "utf8")))).join("\n");
}

describe("ConnectionService", () => {
  it("creates a connection that survives a restart, without the password on disk", async () => {
    const created = await (await service()).create(input);
    expect(created).toMatchObject({ name: "Prod DB", engine: "postgres", readOnly: true, hasPassword: true });
    expect(created).not.toHaveProperty("password");
    expect(created).not.toHaveProperty("secretRef");

    const restarted = await service();
    expect(restarted.list().connections).toEqual([created]);
    expect((await restarted.getConnectionWithSecret(created.id)).secret).toBe("hunter2-very-secret");

    expect(await allFilesText()).not.toContain("hunter2-very-secret");
    expect(await readFile(join(dir, SETTINGS_FILE), "utf8")).not.toMatch(/password/i);
  });

  it("creates a connection without a password", async () => {
    const svc = await service();
    const { password: _, ...noPassword } = input;
    const created = await svc.create(noPassword);
    expect(created.hasPassword).toBe(false);
    expect((await svc.getConnectionWithSecret(created.id)).secret).toBeUndefined();
  });

  it("rejects invalid input with a readable message", async () => {
    const svc = await service();
    await expect(svc.create({ ...input, name: "  " })).rejects.toThrow(InvalidInputError);
    await expect(svc.create({ ...input, engine: "excel" })).rejects.toThrow(InvalidInputError);
    await expect(svc.create({ ...input, color: "red" })).rejects.toThrow(/Colour/);
    await expect(svc.create({ ...input, secretRef: "connection:someone-else" })).rejects.toThrow(InvalidInputError);
    await expect(svc.create(null)).rejects.toThrow(InvalidInputError);
    expect(svc.list().connections).toEqual([]);
  });

  it("updates fields, keeps the password unless told otherwise, and clears colour with null", async () => {
    const svc = await service();
    const { id } = await svc.create(input);

    const updated = await svc.update(id, { name: "Prod (replica)", color: null, readOnly: false });
    expect(updated).toMatchObject({ name: "Prod (replica)", readOnly: false, hasPassword: true });
    expect(updated).not.toHaveProperty("color");
    expect((await svc.getConnectionWithSecret(id)).secret).toBe("hunter2-very-secret");
  });

  it("changes and clears the password", async () => {
    const svc = await service();
    const { id } = await svc.create(input);

    await svc.update(id, { password: "new-pass" });
    expect((await svc.getConnectionWithSecret(id)).secret).toBe("new-pass");

    const cleared = await svc.update(id, { password: null });
    expect(cleared.hasPassword).toBe(false);
    expect((await svc.getConnectionWithSecret(id)).secret).toBeUndefined();
    expect(await allFilesText()).not.toContain("new-pass");
  });

  it("deletes the connection and its password", async () => {
    const svc = await service();
    const { id } = await svc.create(input);
    await svc.delete(id);

    expect(svc.list().connections).toEqual([]);
    const secrets = JSON.parse(await readFile(join(dir, "secrets.json"), "utf8"));
    expect(secrets.entries).toEqual({});
  });

  it("reports unknown and malformed ids", async () => {
    const svc = await service();
    await expect(svc.delete("6f1c2c7e-8d1b-4f6a-9b0e-2a7c1d3e4f5a")).rejects.toThrow(ConnectionNotFoundError);
    await expect(svc.delete("../../etc/passwd")).rejects.toThrow(InvalidInputError);
  });

  it("refuses passwords when the OS has no secure storage, and saves nothing", async () => {
    const svc = await service({ available: false });
    expect(svc.list().canSavePasswords).toBe(false);
    await expect(svc.create(input)).rejects.toThrow(SecretStorageUnavailableError);
    expect(svc.list().connections).toEqual([]);
  });

  it("touches nothing when the settings are read-only", async () => {
    await writeFile(join(dir, SETTINGS_FILE), JSON.stringify({ schemaVersion: 999 }));
    const svc = await service();
    expect(svc.list().warning).toMatch(/newer version/);
    await expect(svc.create(input)).rejects.toThrow(SettingsReadOnlyError);
    expect(await readdir(dir)).toEqual([SETTINGS_FILE]);
  });

  it("duplicates a connection with its password, right after the original", async () => {
    const svc = await service();
    const original = await svc.create(input);
    const other = await svc.create({ ...input, name: "Other", password: "x" });
    const copy = await svc.duplicate(original.id);
    expect(copy).toEqual({ ...original, id: copy.id, name: "Prod DB (copy)" });
    expect(copy.id).not.toBe(original.id);
    expect((await svc.getConnectionWithSecret(copy.id)).secret).toBe("hunter2-very-secret");
    expect(svc.list().connections.map((c) => c.id)).toEqual([original.id, copy.id, other.id]);

    // The copies are independent: deleting one keeps the other's password.
    await svc.delete(original.id);
    expect((await svc.getConnectionWithSecret(copy.id)).secret).toBe("hunter2-very-secret");
    expect((await svc.duplicate(copy.id)).name).toBe("Prod DB (copy 2)");
  });

  it("prunes passwords left behind by a connection that no longer exists", async () => {
    const svc = await service();
    const { id } = await svc.create(input);
    const settings = JSON.parse(await readFile(join(dir, SETTINGS_FILE), "utf8"));
    settings.connections = [];
    await writeFile(join(dir, SETTINGS_FILE), JSON.stringify(settings));

    const restarted = await service();
    await restarted.pruneSecrets();
    const secrets = JSON.parse(await readFile(join(dir, "secrets.json"), "utf8"));
    expect(Object.keys(secrets.entries)).not.toContain(`connection:${id}`);
  });
});

describe("copyName", () => {
  it("adds the first free copy number", () => {
    expect(copyName("Prod", ["Prod"])).toBe("Prod (copy)");
    expect(copyName("Prod", ["Prod", "Prod (copy)"])).toBe("Prod (copy 2)");
    expect(copyName("Prod (copy)", ["Prod", "Prod (copy)"])).toBe("Prod (copy 2)");
  });
});

describe("changesConnection", () => {
  it("is false only for renames and colour changes", () => {
    expect(changesConnection({ name: "x" })).toBe(false);
    expect(changesConnection({ name: "x", color: null })).toBe(false);
    expect(changesConnection({ name: "x", password: "y" })).toBe(true);
    expect(changesConnection({ options: {} })).toBe(true);
    expect(changesConnection({ readOnly: true })).toBe(true);
  });
});

describe("SSH tunnel settings", () => {
  const ssh = { host: "bastion.example.com", port: 22, username: "deploy", privateKeyPath: "/home/deploy/.ssh/id_ed25519" };

  it("saves the SSH settings, and the passphrase in the keychain only", async () => {
    const created = await (await service()).create({ ...input, ssh, sshPassword: "ssh-passphrase-secret" });
    expect(created).toMatchObject({ ssh, hasPassword: true, hasSshPassword: true });
    expect(created.ssh).not.toHaveProperty("secretRef");

    const restarted = await service();
    expect(restarted.list().connections).toEqual([created]);
    expect(await restarted.getConnectionWithSecret(created.id)).toMatchObject({ secret: "hunter2-very-secret", sshSecret: "ssh-passphrase-secret" });
    expect(await allFilesText()).not.toContain("ssh-passphrase-secret");
  });

  it("changes, forgets and removes SSH settings", async () => {
    const svc = await service();
    const created = await svc.create({ ...input, ssh, sshPassword: "one" });

    const moved = await svc.update(created.id, { ssh: { ...ssh, port: 2222 } });
    expect(moved).toMatchObject({ ssh: { port: 2222 }, hasSshPassword: true });
    expect((await svc.getConnectionWithSecret(created.id)).sshSecret).toBe("one");

    expect(await svc.update(created.id, { sshPassword: "two" })).toMatchObject({ hasSshPassword: true });
    expect((await svc.getConnectionWithSecret(created.id)).sshSecret).toBe("two");
    expect(await svc.update(created.id, { sshPassword: null })).toMatchObject({ hasSshPassword: false });

    await svc.update(created.id, { sshPassword: "three" });
    const removed = await svc.update(created.id, { ssh: null });
    expect(removed).not.toHaveProperty("ssh");
    expect(removed.hasSshPassword).toBe(false);
    expect(await allFilesText()).not.toContain("three");
    // Without SSH settings, there's nothing to save an SSH password for.
    expect(await svc.update(created.id, { sshPassword: "four" })).toMatchObject({ hasSshPassword: false });
  });

  it("copies the SSH passphrase with the connection, and deletes it with it", async () => {
    const svc = await service();
    const created = await svc.create({ ...input, ssh, sshPassword: "copied" });
    const copy = await svc.duplicate(created.id);
    expect(copy).toMatchObject({ ssh, hasSshPassword: true });
    expect((await svc.getConnectionWithSecret(copy.id)).sshSecret).toBe("copied");

    await svc.delete(created.id);
    await svc.delete(copy.id);
    expect(await allFilesText()).not.toContain("copied");
  });

  it("validates SSH settings", async () => {
    const svc = await service();
    await expect(svc.create({ ...input, ssh: { ...ssh, host: " " } })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(svc.create({ ...input, ssh: { ...ssh, port: 70000 } })).rejects.toBeInstanceOf(InvalidInputError);
  });
});
