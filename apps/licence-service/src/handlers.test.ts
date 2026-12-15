import { describe, expect, it, vi } from "vitest";
import { verifyLicence } from "@tessera/licensing";
import type { EmailMessage } from "./email.js";
import { createHandlers } from "./handlers.js";
import type { PolarOrder } from "./polar.js";
import { CHECKOUT, order, PRODUCT, SECRET, signedHeaders, signingKey } from "./test-helpers.js";

const NOW = 1_800_000_000_000;
const BASE = "https://tessera.example/api";

function setup(orders: PolarOrder[] = [order()]) {
  const { signing, trusted } = signingKey();
  const sent: EmailMessage[] = [];
  const polar = {
    ordersForCheckout: vi.fn(async (id: string) => orders.filter((o) => o.checkout_id === id)),
    ordersForEmail: vi.fn(async (email: string) => orders.filter((o) => o.customer.email === email)),
  };
  const mailer = { send: vi.fn(async (m: EmailMessage) => void sent.push(m)) };
  const handlers = createHandlers({ config: { polar: { accessToken: "t", webhookSecret: SECRET, productId: PRODUCT, apiBase: "x" }, signing }, polar, mailer, now: () => NOW });
  return { handlers, sent, polar, mailer, trusted };
}

function webhookRequest(event: unknown, headers?: Headers): Request {
  const body = JSON.stringify(event);
  return new Request(`${BASE}/webhook`, { method: "POST", body, headers: headers ?? signedHeaders(body, SECRET, NOW / 1000) });
}

describe("webhook", () => {
  it("emails a working licence key when an order is paid", async () => {
    const { handlers, sent, trusted } = setup();
    const response = await handlers.webhook(webhookRequest({ type: "order.paid", data: order() }));
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "ada@example.com", subject: "Your Tessera licence key", idempotencyKey: "order-ord-1" });
    const key = /TESSERA1\.\S+/.exec(sent[0]!.text)![0];
    expect(verifyLicence(key, [trusted]).id).toBe("ord-1");
  });

  it("rejects a request Polar didn't sign, and sends nothing", async () => {
    const { handlers, sent } = setup();
    const response = await handlers.webhook(webhookRequest({ type: "order.paid", data: order() }, new Headers({ "webhook-id": "x", "webhook-timestamp": "1", "webhook-signature": "v1,AAAA" })));
    expect(response.status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  it("acknowledges other events and orders that don't earn a licence, without emailing", async () => {
    const { handlers, sent } = setup();
    expect((await handlers.webhook(webhookRequest({ type: "order.created", data: order() }))).status).toBe(202);
    expect((await handlers.webhook(webhookRequest({ type: "order.paid", data: order({ product_id: "other" }) }))).status).toBe(202);
    expect(sent).toHaveLength(0);
  });

  it("answers 500 when the email fails, so Polar tries again", async () => {
    const { handlers, mailer } = setup();
    mailer.send.mockRejectedValueOnce(new Error("down"));
    expect((await handlers.webhook(webhookRequest({ type: "order.paid", data: order() }))).status).toBe(500);
  });
});

describe("claim", () => {
  it("returns the key for a paid checkout", async () => {
    const { handlers, trusted } = setup();
    const response = await handlers.claim(new Request(`${BASE}/claim?checkout_id=${CHECKOUT}`));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as { status: string; key: string; email: string };
    expect(body).toMatchObject({ status: "ready", email: "ada@example.com" });
    expect(verifyLicence(body.key, [trusted]).id).toBe("ord-1");
  });

  it("says pending while the order isn't there yet, or isn't paid", async () => {
    const { handlers } = setup([order({ status: "pending", paid: false })]);
    const response = await handlers.claim(new Request(`${BASE}/claim?checkout_id=${CHECKOUT}`));
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: "pending" });
  });

  it("refuses a malformed checkout id without asking Polar", async () => {
    const { handlers, polar } = setup();
    expect((await handlers.claim(new Request(`${BASE}/claim?checkout_id=../orders`))).status).toBe(400);
    expect(polar.ordersForCheckout).not.toHaveBeenCalled();
  });

  it("answers 502 when Polar can't be reached", async () => {
    const { handlers, polar } = setup();
    polar.ordersForCheckout.mockRejectedValueOnce(new Error("down"));
    expect((await handlers.claim(new Request(`${BASE}/claim?checkout_id=${CHECKOUT}`))).status).toBe(502);
  });
});

describe("resend", () => {
  const post = (body: unknown) => new Request(`${BASE}/resend`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

  it("emails every key the buyer owns, in one email", async () => {
    const { handlers, sent } = setup([order(), order({ id: "ord-2", checkout_id: null })]);
    const response = await handlers.resend(post({ email: " ada@example.com " }));
    expect(response.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("Your Tessera licence keys");
    expect(sent[0]!.text.match(/TESSERA1\./g)).toHaveLength(2);
    expect(sent[0]!.idempotencyKey).toMatch(/^resend-2027-01-15-[0-9a-f]{64}$/);
  });

  it("answers the same for an address that bought nothing, and sends nothing", async () => {
    const { handlers, sent } = setup();
    const known = await (await handlers.resend(post({ email: "ada@example.com" }))).json();
    const unknown = await handlers.resend(post({ email: "nobody@example.com" }));
    expect(unknown.status).toBe(202);
    expect(await unknown.json()).toEqual(known);
    expect(sent).toHaveLength(1);
  });

  it("doesn't re-send keys of refunded orders", async () => {
    const { handlers, sent } = setup([order({ status: "refunded" })]);
    expect((await handlers.resend(post({ email: "ada@example.com" }))).status).toBe(202);
    expect(sent).toHaveLength(0);
  });

  it("asks for a real email address", async () => {
    const { handlers, polar } = setup();
    expect((await handlers.resend(post({ email: "not an email" }))).status).toBe(400);
    expect((await handlers.resend(new Request(`${BASE}/resend`, { method: "POST", body: "{" }))).status).toBe(400);
    expect(polar.ordersForEmail).not.toHaveBeenCalled();
  });
});
