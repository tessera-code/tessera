import { createHmac, generateKeyPairSync } from "node:crypto";
import type { TrustedKey } from "@tessera/licensing";
import type { PolarOrder } from "./polar.js";

export const PRODUCT = "11111111-2222-4333-8444-555555555555";
export const CHECKOUT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

export function signingKey(keyId = "k-test") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trusted: TrustedKey = { id: keyId, publicKey: publicKey.export({ format: "jwk" }).x! };
  return { signing: { keyId, privateKey }, trusted, pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
}

export function order(overrides: Partial<PolarOrder> = {}): PolarOrder {
  return {
    id: "ord-1",
    created_at: "2026-12-15T10:00:00Z",
    status: "paid",
    paid: true,
    product_id: PRODUCT,
    checkout_id: CHECKOUT,
    billing_name: "Ada Lovelace",
    customer: { email: "ada@example.com", name: "Ada" },
    ...overrides,
  };
}

/** Headers as Polar sends them, signed the Standard Webhooks way. */
export function signedHeaders(body: string, secret: string, timestamp: number, id = "msg_1"): Headers {
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return new Headers({ "webhook-id": id, "webhook-timestamp": String(timestamp), "webhook-signature": `v1,${sig}` });
}

export const SECRET = `whsec_${Buffer.from("a test secret of thirty-two bytes").toString("base64")}`;
