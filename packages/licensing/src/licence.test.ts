import { describe, expect, it } from "vitest";
import { findLicenceKey, generateSigningKey, LicenceError, signLicence, verifyLicence, type Licence, type TrustedKey } from "./index.js";

const signer = generateSigningKey();
const keys: TrustedKey[] = [{ id: "k1", publicKey: signer.publicKey }];
const licence: Licence = { id: "order-1001", keyId: "k1", email: "ada@example.test", name: "Ada", issuedAt: "2026-12-14T10:00:00Z" };

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    if (err instanceof LicenceError) return err.code;
    throw err;
  }
  return "valid";
};

describe("verifyLicence", () => {
  it("accepts a licence signed with a trusted key", () => {
    expect(verifyLicence(signLicence(licence, signer.privateKey), keys)).toEqual(licence);
  });

  it("finds the key inside pasted text with line breaks", () => {
    const key = signLicence(licence, signer.privateKey);
    const pasted = `Your licence key:\n\n${key.slice(0, 40)}\n${key.slice(40, 90)}\r\n${key.slice(90)}\n\nThanks!`;
    expect(verifyLicence(pasted, keys).email).toBe("ada@example.test");
    expect(findLicenceKey(pasted)).toBe(key);
  });

  it("rejects a licence whose details were changed", () => {
    const [prefix, , signature] = signLicence(licence, signer.privateKey).split(".");
    const forged = Buffer.from(JSON.stringify({ ...licence, email: "eve@example.test" })).toString("base64url");
    expect(code(() => verifyLicence(`${prefix}.${forged}.${signature}`, keys))).toBe("bad-signature");
  });

  it("rejects a damaged signature", () => {
    const key = signLicence(licence, signer.privateKey);
    const last = key.at(-2) === "A" ? "B" : "A";
    expect(code(() => verifyLicence(`${key.slice(0, -2)}${last}${key.at(-1)}`, keys))).toBe("bad-signature");
  });

  it("rejects a licence signed with another key", () => {
    const other = generateSigningKey();
    expect(code(() => verifyLicence(signLicence(licence, other.privateKey), keys))).toBe("bad-signature");
    expect(code(() => verifyLicence(signLicence({ ...licence, keyId: "k2" }, other.privateKey), keys))).toBe("unknown-key");
  });

  it("rejects text that isn't a licence", () => {
    expect(code(() => verifyLicence("hello", keys))).toBe("malformed");
    expect(code(() => verifyLicence("TESSERA1.bm90IGpzb24.c2ln", keys))).toBe("malformed");
    const noEmail = Buffer.from(JSON.stringify({ ...licence, email: "" })).toString("base64url");
    expect(code(() => verifyLicence(`TESSERA1.${noEmail}.c2ln`, keys))).toBe("malformed");
  });

  it("accepts nothing while no key is trusted", () => {
    expect(code(() => verifyLicence(signLicence(licence, signer.privateKey), []))).toBe("unknown-key");
  });
});
