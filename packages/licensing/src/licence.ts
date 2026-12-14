import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";

/**
 * A Tessera licence key is one line of text:
 *
 *   TESSERA1.<payload>.<signature>
 *
 * `payload` is the licence's JSON, base64url-encoded. `signature` is the Ed25519 signature
 * (base64url) of the ASCII text before the last dot, made with Tessera's private key, which
 * only the licence service holds (#28). The app checks it with the matching public key, built
 * in, so no network is needed. A licence never expires and covers every version (ADR 0002).
 */
export const LICENCE_PREFIX = "TESSERA1";

export interface LicencePayload {
  /** Unique per licence, e.g. the order number. */
  id: string;
  /** Which signing key made the signature (see `TrustedKey`). */
  keyId: string;
  /** The buyer, shown in the app. */
  email: string;
  name?: string;
  /** When the licence was issued, as an ISO 8601 date-time. */
  issuedAt: string;
}

export type Licence = LicencePayload;

/** A public key the app trusts, as 32 raw bytes in base64url. */
export interface TrustedKey {
  id: string;
  publicKey: string;
}

export type LicenceErrorCode = "malformed" | "unknown-key" | "bad-signature";

export class LicenceError extends Error {
  constructor(
    readonly code: LicenceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LicenceError";
  }
}

// An Ed25519 signature is 64 bytes: exactly 86 base64url characters. The fixed length marks where
// the key ends, even when the text after it was joined on when line breaks were removed.
const TOKEN = new RegExp(`${LICENCE_PREFIX}\\.([A-Za-z0-9_-]+)\\.([A-Za-z0-9_-]{86})`);

/** The licence key in `text` (see `verifyLicence`), without the text around it or line breaks. */
export function findLicenceKey(text: string): string | undefined {
  return TOKEN.exec(text.replace(/\s+/g, ""))?.[0];
}

/**
 * Reads and checks a licence key. `text` may hold other text around the key, and line breaks
 * inside it (e-mail programs wrap long lines). Throws `LicenceError` when it isn't a valid
 * licence signed by one of `keys`.
 */
export function verifyLicence(text: string, keys: readonly TrustedKey[]): Licence {
  const match = TOKEN.exec(text.replace(/\s+/g, ""));
  if (!match) throw new LicenceError("malformed", "This isn't a Tessera licence key. It starts with TESSERA1.");
  const [, encodedPayload, encodedSignature] = match as unknown as [string, string, string];

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    throw new LicenceError("malformed", "The licence key is damaged. Copy it again from the e-mail, all of it.");
  }
  const licence = readPayload(payload);

  const key = keys.find((k) => k.id === licence.keyId);
  if (!key) throw new LicenceError("unknown-key", "This licence key wasn't issued for this version of Tessera.");
  const signed = Buffer.from(`${LICENCE_PREFIX}.${encodedPayload}`, "ascii");
  const signature = Buffer.from(encodedSignature, "base64url");
  if (!verify(null, signed, publicKeyObject(key.publicKey), signature)) {
    throw new LicenceError("bad-signature", "The licence key is damaged or has been changed. Copy it again from the e-mail, all of it.");
  }
  return licence;
}

/** Makes a licence key. For the licence service (#28) and tests; the app never signs. */
export function signLicence(licence: Licence, privateKey: string | KeyObject): string {
  const key = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const encodedPayload = Buffer.from(JSON.stringify(readPayload(licence)), "utf8").toString("base64url");
  const signed = `${LICENCE_PREFIX}.${encodedPayload}`;
  return `${signed}.${sign(null, Buffer.from(signed, "ascii"), key).toString("base64url")}`;
}

/** A new signing key pair: the public key as `TrustedKey.publicKey`, the private key as PKCS #8 PEM. */
export function generateSigningKey(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  return { publicKey: jwk.x!, privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
}

function publicKeyObject(raw: string): KeyObject {
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw }, format: "jwk" });
}

function readPayload(value: unknown): Licence {
  const bad = () => new LicenceError("malformed", "The licence key is damaged. Copy it again from the e-mail, all of it.");
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw bad();
  const v = value as Record<string, unknown>;
  const nonEmpty = (x: unknown): x is string => typeof x === "string" && x.trim() !== "";
  if (!nonEmpty(v["id"]) || !nonEmpty(v["keyId"]) || !nonEmpty(v["email"]) || !nonEmpty(v["issuedAt"])) throw bad();
  if (Number.isNaN(Date.parse(v["issuedAt"]))) throw bad();
  if (v["name"] !== undefined && typeof v["name"] !== "string") throw bad();
  return {
    id: v["id"],
    keyId: v["keyId"],
    email: v["email"],
    ...(nonEmpty(v["name"]) ? { name: v["name"] } : {}),
    issuedAt: v["issuedAt"],
  };
}
