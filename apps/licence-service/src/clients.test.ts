import { describe, expect, it, vi } from "vitest";
import { EmailError, licenceEmail, resendMailer } from "./email.js";
import { PolarClient, PolarError } from "./polar.js";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe("PolarClient", () => {
  it("finds a checkout's orders with the access token", async () => {
    const fetchFn = vi.fn(async () => ok({ items: [{ id: "ord-1" }], pagination: { total_count: 1, max_page: 1 } }));
    const orders = await new PolarClient("https://sandbox-api.polar.sh", "polar_oat_x", fetchFn as unknown as typeof fetch).ordersForCheckout("chk");
    expect(orders).toEqual([{ id: "ord-1" }]);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://sandbox-api.polar.sh/v1/orders/?checkout_id=chk&limit=10");
    expect(init.headers).toMatchObject({ Authorization: "Bearer polar_oat_x" });
  });

  it("finds orders by email through the customers with that email", async () => {
    const fetchFn = vi.fn(async (url: string) => (url.includes("/customers/") ? ok({ items: [{ id: "c1" }, { id: "c2" }] }) : ok({ items: [{ id: `o-${new URL(url).searchParams.get("customer_id")}` }] })));
    const orders = await new PolarClient("https://api.polar.sh", "t", fetchFn as unknown as typeof fetch).ordersForEmail("a+b@example.com", "prod");
    expect(orders).toEqual([{ id: "o-c1" }, { id: "o-c2" }]);
    expect(fetchFn.mock.calls[0]![0]).toBe("https://api.polar.sh/v1/customers/?email=a%2Bb%40example.com&limit=10");
    expect(fetchFn.mock.calls[1]![0]).toContain("product_id=prod");
  });

  it("throws PolarError on an error answer", async () => {
    const client = new PolarClient("https://api.polar.sh", "t", (async () => new Response("no", { status: 401 })) as unknown as typeof fetch);
    await expect(client.ordersForCheckout("chk")).rejects.toThrow(PolarError);
  });
});

describe("resendMailer", () => {
  it("posts the email with an idempotency key", async () => {
    const fetchFn = vi.fn(async () => ok({ id: "e1" }));
    await resendMailer({ apiKey: "re_x", from: "Tessera <l@example.com>", replyTo: "help@example.com" }, fetchFn as unknown as typeof fetch).send({ to: "ada@example.com", subject: "S", text: "T", idempotencyKey: "order-1" });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.headers).toMatchObject({ Authorization: "Bearer re_x", "Idempotency-Key": "order-1" });
    expect(JSON.parse(init.body as string)).toEqual({ from: "Tessera <l@example.com>", to: ["ada@example.com"], subject: "S", text: "T", reply_to: "help@example.com" });
  });

  it("treats an already-used idempotency key as sent, and other errors as failures", async () => {
    const answer = (status: number) => (async () => new Response("", { status })) as unknown as typeof fetch;
    const message = { to: "a@b.co", subject: "S", text: "T", idempotencyKey: "k" };
    await expect(resendMailer({ apiKey: "k", from: "f" }, answer(409)).send(message)).resolves.toBeUndefined();
    await expect(resendMailer({ apiKey: "k", from: "f" }, answer(500)).send(message)).rejects.toThrow(EmailError);
  });
});

describe("licenceEmail", () => {
  it("says how to use the key", () => {
    const { subject, text } = licenceEmail([{ key: "TESSERA1.abc.def", email: "a@b.co", orderId: "o" }]);
    expect(subject).toBe("Your Tessera licence key");
    expect(text).toContain("TESSERA1.abc.def");
    expect(text).toContain("Settings → Licence");
  });
});
