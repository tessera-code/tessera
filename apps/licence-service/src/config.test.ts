import { describe, expect, it } from "vitest";
import { ConfigError, POLAR_API, readConfig } from "./config.js";
import { signingKey } from "./test-helpers.js";

const { pem } = signingKey();
const env = {
  POLAR_ACCESS_TOKEN: "polar_oat_x",
  POLAR_WEBHOOK_SECRET: "whsec_x",
  POLAR_PRODUCT_ID: "prod",
  LICENCE_KEY_ID: "k1",
  LICENCE_PRIVATE_KEY: pem.trim().replace(/\n/g, "\\n"),
  RESEND_API_KEY: "re_x",
  EMAIL_FROM: "Tessera <licences@example.com>",
};

describe("readConfig", () => {
  it("reads the settings, with a one-line private key", () => {
    const config = readConfig(env);
    expect(config.polar).toEqual({ accessToken: "polar_oat_x", webhookSecret: "whsec_x", productId: "prod", apiBase: POLAR_API.production });
    expect(config.signing.privateKey.asymmetricKeyType).toBe("ed25519");
    expect(config.email).toEqual({ apiKey: "re_x", from: "Tessera <licences@example.com>" });
  });

  it("uses Polar's sandbox when asked", () => {
    expect(readConfig({ ...env, POLAR_SANDBOX: "true", EMAIL_REPLY_TO: "help@example.com" })).toMatchObject({ polar: { apiBase: POLAR_API.sandbox }, email: { replyTo: "help@example.com" } });
  });

  it("names every missing setting, and never shows a value", () => {
    const attempt = () => readConfig({ ...env, POLAR_ACCESS_TOKEN: "", RESEND_API_KEY: undefined });
    expect(attempt).toThrow(ConfigError);
    expect(attempt).toThrow(/POLAR_ACCESS_TOKEN is not set; RESEND_API_KEY is not set/);
  });

  it("rejects a private key that isn't an Ed25519 key", () => {
    expect(() => readConfig({ ...env, LICENCE_PRIVATE_KEY: "not a key" })).toThrow(/LICENCE_PRIVATE_KEY is not a readable private key/);
    expect(() => readConfig({ ...env, LICENCE_PRIVATE_KEY: "super-secret-value" })).not.toThrow(/super-secret-value/);
  });
});
