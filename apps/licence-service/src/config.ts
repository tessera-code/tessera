import { createPrivateKey, type KeyObject } from "node:crypto";

/** Everything the service needs, read from its settings (environment variables). */
export interface ServiceConfig {
  polar: {
    /** Organization access token, with orders:read and customers:read. */
    accessToken: string;
    /** The webhook endpoint's `whsec_…` secret. */
    webhookSecret: string;
    /** The Polar product that is a Tessera licence. Orders for anything else are ignored. */
    productId: string;
    apiBase: string;
  };
  signing: {
    /** Must match the id of a key in the app's TRUSTED_KEYS. */
    keyId: string;
    privateKey: KeyObject;
  };
  email: {
    /** Resend API key. */
    apiKey: string;
    /** e.g. `Tessera <licences@example.com>`, on a domain verified in Resend. */
    from: string;
    replyTo?: string;
  };
}

export const POLAR_API = { production: "https://api.polar.sh", sandbox: "https://sandbox-api.polar.sh" } as const;

export class ConfigError extends Error {
  override name = "ConfigError";
}

/**
 * Reads the settings:
 *
 * - POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET, POLAR_PRODUCT_ID
 * - POLAR_SANDBOX: "true" to use Polar's sandbox (test purchases)
 * - LICENCE_KEY_ID, LICENCE_PRIVATE_KEY (PEM; `\n` may stand for line breaks)
 * - RESEND_API_KEY, EMAIL_FROM, and optionally EMAIL_REPLY_TO
 *
 * Throws `ConfigError` naming every missing or unusable setting, never their values.
 */
export function readConfig(env: Readonly<Record<string, string | undefined>>): ServiceConfig {
  const problems: string[] = [];
  const need = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) problems.push(`${name} is not set`);
    return value ?? "";
  };
  const accessToken = need("POLAR_ACCESS_TOKEN");
  const webhookSecret = need("POLAR_WEBHOOK_SECRET");
  const productId = need("POLAR_PRODUCT_ID");
  const keyId = need("LICENCE_KEY_ID");
  const pem = need("LICENCE_PRIVATE_KEY");
  const apiKey = need("RESEND_API_KEY");
  const from = need("EMAIL_FROM");
  const replyTo = env["EMAIL_REPLY_TO"]?.trim();

  let privateKey: KeyObject | undefined;
  if (pem) {
    try {
      privateKey = createPrivateKey(pem.replace(/\\n/g, "\n"));
      if (privateKey.asymmetricKeyType !== "ed25519") problems.push("LICENCE_PRIVATE_KEY is not an Ed25519 key");
    } catch {
      problems.push("LICENCE_PRIVATE_KEY is not a readable private key");
    }
  }
  if (problems.length > 0 || !privateKey) throw new ConfigError(`The licence service isn't set up: ${problems.join("; ")}.`);

  return {
    polar: { accessToken, webhookSecret, productId, apiBase: env["POLAR_SANDBOX"]?.trim() === "true" ? POLAR_API.sandbox : POLAR_API.production },
    signing: { keyId, privateKey },
    email: { apiKey, from, ...(replyTo ? { replyTo } : {}) },
  };
}
