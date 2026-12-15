import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SECRET, signedHeaders } from "./test-helpers.js";
import { verifyWebhook, WebhookError } from "./webhook.js";

const NOW = 1_800_000_000_000;
const ts = NOW / 1000;
const body = JSON.stringify({ type: "order.paid", data: { id: "ord-1" } });

describe("verifyWebhook", () => {
  it("accepts a Standard Webhooks signature and returns the body", () => {
    expect(verifyWebhook(body, signedHeaders(body, SECRET, ts), SECRET, NOW)).toEqual({ type: "order.paid", data: { id: "ord-1" } });
  });

  it("accepts Polar's older scheme, keyed by the secret's own text", () => {
    const sig = createHmac("sha256", Buffer.from(SECRET, "utf8")).update(`msg_1.${ts}.${body}`).digest("base64");
    const headers = new Headers({ "webhook-id": "msg_1", "webhook-timestamp": String(ts), "webhook-signature": `v1,${sig}` });
    expect(verifyWebhook(body, headers, SECRET, NOW)).toMatchObject({ type: "order.paid" });
  });

  it("accepts any one of several listed signatures", () => {
    const headers = signedHeaders(body, SECRET, ts);
    headers.set("webhook-signature", `v1,bm90LWl0 ${headers.get("webhook-signature")}`);
    expect(() => verifyWebhook(body, headers, SECRET, NOW)).not.toThrow();
  });

  it("rejects a changed body, a wrong secret, and missing headers", () => {
    const headers = signedHeaders(body, SECRET, ts);
    expect(() => verifyWebhook(body.replace("ord-1", "ord-2"), headers, SECRET, NOW)).toThrow(WebhookError);
    expect(() => verifyWebhook(body, headers, `whsec_${Buffer.from("another secret").toString("base64")}`, NOW)).toThrow(WebhookError);
    expect(() => verifyWebhook(body, new Headers(), SECRET, NOW)).toThrow(WebhookError);
  });

  it("rejects a timestamp more than five minutes off, so old requests can't be replayed", () => {
    expect(() => verifyWebhook(body, signedHeaders(body, SECRET, ts - 301), SECRET, NOW)).toThrow(/timestamp/);
    expect(() => verifyWebhook(body, signedHeaders(body, SECRET, ts + 301), SECRET, NOW)).toThrow(/timestamp/);
    expect(() => verifyWebhook(body, signedHeaders(body, SECRET, ts - 299), SECRET, NOW)).not.toThrow();
  });
});
