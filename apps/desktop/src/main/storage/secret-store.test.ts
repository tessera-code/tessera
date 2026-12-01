import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SECRETS_FILE, SecretStorageUnavailableError, SecretStore } from "./secret-store";
import { fakeCipher, tempDir } from "./test-helpers";

let dir: string;
let cleanup: () => Promise<void>;

beforeEach(async () => ({ dir, cleanup } = await tempDir()));
afterEach(() => cleanup());

describe("SecretStore", () => {
  it("stores secrets encrypted and reads them back after reopening", async () => {
    const store = await SecretStore.open({ dir, cipher: fakeCipher() });
    await store.set("connection:1", "s3cret-p@ss");

    const text = await readFile(join(dir, SECRETS_FILE), "utf8");
    expect(text).not.toContain("s3cret-p@ss");

    const reopened = await SecretStore.open({ dir, cipher: fakeCipher() });
    expect(reopened.has("connection:1")).toBe(true);
    expect(await reopened.get("connection:1")).toBe("s3cret-p@ss");
  });

  it("deletes secrets", async () => {
    const store = await SecretStore.open({ dir, cipher: fakeCipher() });
    await store.set("a", "1");
    await store.delete("a");
    expect(store.has("a")).toBe(false);
    expect(await store.get("a")).toBeUndefined();
  });

  it("refuses to store anything when the OS has no secure storage", async () => {
    const store = await SecretStore.open({ dir, cipher: fakeCipher({ available: false }) });
    expect(store.available).toBe(false);
    await expect(store.set("a", "1")).rejects.toThrow(SecretStorageUnavailableError);
    expect(await readdir(dir)).toEqual([]);
  });

  it("re-encrypts a secret when the OS asks for it", async () => {
    await (await SecretStore.open({ dir, cipher: fakeCipher() })).set("a", "pw");
    const cipher = fakeCipher({ reEncrypt: true });
    const store = await SecretStore.open({ dir, cipher });
    expect(await store.get("a")).toBe("pw");
    expect(cipher.encryptCalls).toBe(1);
  });

  it("prunes secrets nothing refers to", async () => {
    const store = await SecretStore.open({ dir, cipher: fakeCipher() });
    await store.set("keep", "1");
    await store.set("drop", "2");
    await store.prune(new Set(["keep"]));
    expect(store.has("keep")).toBe(true);
    expect(store.has("drop")).toBe(false);
  });

  it("sets a damaged file aside", async () => {
    await writeFile(join(dir, SECRETS_FILE), "garbage");
    const store = await SecretStore.open({ dir, cipher: fakeCipher(), now: () => new Date("2026-12-01T10:00:00.000Z") });
    expect(store.warning).toMatch(/set aside/);
    expect(await readdir(dir)).toEqual(["secrets.damaged-2026-12-01T10-00-00-000Z.json"]);
  });
});
