import { createHmac, timingSafeEqual } from "node:crypto";

/** How far a webhook's timestamp may be from our clock, as Polar's SDKs allow. */
const TOLERANCE_SECONDS = 5 * 60;

export class WebhookError extends Error {
  override name = "WebhookError";
}

/**
 * Checks that a webhook really came from Polar and returns its parsed body. `body` must be the
 * raw request text, exactly as received. Throws `WebhookError` otherwise.
 *
 * Polar signs `{webhook-id}.{webhook-timestamp}.{body}` with HMAC-SHA256 and sends
 * `webhook-signature: v1,<base64>` (several may be listed, separated by spaces). Which key it
 * uses depends on when the secret was made: secrets from 8 September 2026 on follow Standard
 * Webhooks (the base64 text after `whsec_` is the key); older ones use the UTF-8 bytes of the
 * whole `whsec_…` string. Like Polar's SDKs, both are tried.
 */
export function verifyWebhook(body: string, headers: Headers, secret: string, now: number = Date.now()): unknown {
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signatures = headers.get("webhook-signature");
  if (!id || !timestamp || !signatures) throw new WebhookError("Missing webhook headers.");

  const sent = Number(timestamp);
  if (!/^\d+$/.test(timestamp) || Math.abs(now / 1000 - sent) > TOLERANCE_SECONDS) throw new WebhookError("Webhook timestamp is too old or too new.");

  const signed = `${id}.${timestamp}.${body}`;
  const expected = signingKeys(secret).map((key) => createHmac("sha256", key).update(signed).digest());
  const offered = signatures
    .split(" ")
    .filter((s) => s.startsWith("v1,"))
    .map((s) => Buffer.from(s.slice(3), "base64"));
  const ok = offered.some((sig) => expected.some((exp) => sig.length === exp.length && timingSafeEqual(sig, exp)));
  if (!ok) throw new WebhookError("Webhook signature doesn't match.");

  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new WebhookError("Webhook body isn't JSON.");
  }
}

function signingKeys(secret: string): Buffer[] {
  const keys = [Buffer.from(secret, "utf8")];
  const standard = Buffer.from(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret, "base64");
  if (standard.length > 0) keys.push(standard);
  return keys;
}
