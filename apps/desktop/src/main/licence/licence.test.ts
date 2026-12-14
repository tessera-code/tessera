import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isTesseraError, type ConnectionConfig } from "@tessera/core";
import { generateSigningKey, signLicence, type TrustedKey } from "@tessera/licensing";
import { tempDir } from "../storage/test-helpers";
import { Entitlements, isLocalConnection } from "./entitlements";
import { LICENCE_FILE, LicenceService } from "./licence-service";

const signer = generateSigningKey();
const keys: TrustedKey[] = [{ id: "test", publicKey: signer.publicKey }];
const key = signLicence({ id: "order-1", keyId: "test", email: "ada@example.test", issuedAt: "2026-12-14T10:00:00Z" }, signer.privateKey);

let dir: string;
let cleanup: () => Promise<void>;
beforeEach(async () => ({ dir, cleanup } = await tempDir()));
afterEach(() => cleanup());

describe("LicenceService", () => {
  it("starts without a licence", async () => {
    const service = await LicenceService.open({ dir, keys });
    expect(service.status()).toEqual({ state: "none" });
    expect(service.isLicensed()).toBe(false);
  });

  it("saves a valid licence and finds it again on the next start", async () => {
    const service = await LicenceService.open({ dir, keys });
    const status = await service.install(`Here it is:\n${key}\n`);
    expect(status).toMatchObject({ state: "valid", email: "ada@example.test", id: "order-1" });
    expect(await readFile(join(dir, LICENCE_FILE), "utf8")).toBe(`${key}\n`);

    const reopened = await LicenceService.open({ dir, keys });
    expect(reopened.isLicensed()).toBe(true);
  });

  it("refuses an invalid licence and keeps the current one", async () => {
    const service = await LicenceService.open({ dir, keys });
    await service.install(key);
    const forged = generateSigningKey();
    const other = signLicence({ id: "x", keyId: "test", email: "eve@example.test", issuedAt: "2026-12-14T10:00:00Z" }, forged.privateKey);
    await expect(service.install(other)).rejects.toSatisfy((err) => isTesseraError(err) && err.code === "invalid-input");
    expect(service.isLicensed()).toBe(true);
  });

  it("shows a saved licence that no longer verifies as invalid", async () => {
    await writeFile(join(dir, LICENCE_FILE), key.replace("TESSERA1.", "TESSERA1.x"));
    const service = await LicenceService.open({ dir, keys });
    expect(service.status().state).toBe("invalid");
    expect(service.isLicensed()).toBe(false);
  });

  it("removes the licence", async () => {
    const service = await LicenceService.open({ dir, keys });
    await service.install(key);
    expect(await service.remove()).toEqual({ state: "none" });
    expect((await LicenceService.open({ dir, keys })).isLicensed()).toBe(false);
  });
});

describe("Entitlements", () => {
  const config = (host: string, ssh = false): ConnectionConfig => ({
    id: "c",
    name: "c",
    engine: "postgres",
    options: { host },
    readOnly: false,
    ...(ssh ? { ssh: { host: "bastion.example.com", port: 22, username: "me" } } : {}),
  });
  const factory = { isLocal: (c: ConnectionConfig) => c.options["host"] === "localhost" };

  it("counts tunnelled and unknown connections as remote", () => {
    expect(isLocalConnection(config("localhost"), factory)).toBe(true);
    expect(isLocalConnection(config("localhost", true), factory)).toBe(false);
    expect(isLocalConnection(config("db.example.com"), factory)).toBe(false);
    expect(isLocalConnection(config("localhost"), {})).toBe(false);
  });

  it("allows paid functionality locally, or anywhere with a licence", () => {
    let licensed = false;
    const entitlements = new Entitlements({ isLicensed: () => licensed }, () => factory, true);
    expect(() => entitlements.require(config("localhost"), "Schema compare")).not.toThrow();
    expect(() => entitlements.require(config("db.example.com"), "Schema compare")).toThrow(/Schema compare on remote databases needs a Tessera licence/);
    licensed = true;
    expect(() => entitlements.require(config("db.example.com"), "Schema compare")).not.toThrow();
  });

  it("locks nothing until licences are on sale", () => {
    const entitlements = new Entitlements({ isLicensed: () => false }, () => factory, false);
    expect(entitlements.allows(config("db.example.com", true))).toBe(true);
  });
});
