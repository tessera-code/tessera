import { createHash } from "node:crypto";
import type { ServiceConfig } from "./config.js";
import { licenceEmail, type Mailer } from "./email.js";
import { earnsLicence, licenceFor } from "./issue.js";
import type { PolarClient, PolarOrder } from "./polar.js";
import { verifyWebhook, WebhookError } from "./webhook.js";

export interface Services {
  config: Pick<ServiceConfig, "polar" | "signing">;
  polar: Pick<PolarClient, "ordersForCheckout" | "ordersForEmail">;
  mailer: Mailer;
  now?: () => number;
  log?: (message: string) => void;
}

export interface Handlers {
  /** POST, from Polar: on `order.paid`, emails the licence key to the buyer. */
  webhook(request: Request): Promise<Response>;
  /** GET ?checkout_id=…, from the website's thank-you page: the key for that checkout, once paid. */
  claim(request: Request): Promise<Response>;
  /** POST {"email": "…"}, from the website's lost-key form: emails that buyer's keys to them again. */
  resend(request: Request): Promise<Response>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The licence service's three HTTP endpoints, as plain Fetch API handlers so any host can run
 * them. Nothing is stored: keys are made again from Polar's orders whenever they're needed.
 */
export function createHandlers(services: Services): Handlers {
  const { config, polar, mailer } = services;
  const now = services.now ?? Date.now;
  const log = services.log ?? (() => undefined);
  const issue = (order: PolarOrder) => licenceFor(order, config.signing);

  return {
    async webhook(request) {
      if (request.method !== "POST") return json(405, { error: "Use POST." });
      const body = await request.text();
      let event: unknown;
      try {
        event = verifyWebhook(body, request.headers, config.polar.webhookSecret, now());
      } catch (err) {
        if (err instanceof WebhookError) {
          log(`Rejected a webhook: ${err.message}`);
          return json(401, { error: "Invalid signature." });
        }
        throw err;
      }
      const { type, data } = (event ?? {}) as { type?: unknown; data?: PolarOrder };
      // Other events are acknowledged, so Polar doesn't retry them.
      if (type !== "order.paid" || !data) return json(202, { ignored: true });
      if (!earnsLicence(data, config.polar.productId)) {
        log(`Order ${data.id} doesn't earn a licence (product ${data.product_id}, status ${data.status}).`);
        return json(202, { ignored: true });
      }
      const licence = issue(data);
      try {
        await mailer.send({ to: licence.email, ...licenceEmail([licence]), idempotencyKey: `order-${licence.orderId}` });
      } catch (err) {
        // Polar retries failed deliveries; the idempotency key stops a retry sending twice.
        log(`Couldn't email the licence for order ${licence.orderId}: ${String(err)}`);
        return json(500, { error: "Couldn't send the email." });
      }
      log(`Sent the licence for order ${licence.orderId}.`);
      return json(200, { sent: true });
    },

    async claim(request) {
      if (request.method !== "GET") return json(405, { error: "Use GET." });
      const checkoutId = new URL(request.url).searchParams.get("checkout_id") ?? "";
      if (!UUID.test(checkoutId)) return json(400, { error: "Missing or malformed checkout_id." });
      let orders: PolarOrder[];
      try {
        orders = await polar.ordersForCheckout(checkoutId);
      } catch (err) {
        log(`Couldn't look up checkout ${checkoutId}: ${String(err)}`);
        return json(502, { error: "Couldn't reach the payment provider. Try again in a minute." });
      }
      const order = orders.find((o) => earnsLicence(o, config.polar.productId));
      // The order appears a few seconds after the checkout succeeds: the page asks again.
      if (!order) return json(202, { status: "pending" });
      const { key, email } = issue(order);
      return json(200, { status: "ready", key, email });
    },

    async resend(request) {
      if (request.method !== "POST") return json(405, { error: "Use POST." });
      let email: string;
      try {
        const body = (await request.json()) as { email?: unknown };
        email = typeof body.email === "string" ? body.email.trim() : "";
      } catch {
        email = "";
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json(400, { error: "Enter the email address you bought Tessera with." });

      // The answer is the same whether or not the address bought anything, so the form can't be
      // used to find out who the customers are. Keys only ever go to the buyer's own address.
      const done = json(202, { status: "sent-if-found" });
      let orders: PolarOrder[];
      try {
        orders = await polar.ordersForEmail(email, config.polar.productId);
      } catch (err) {
        log(`Couldn't look up orders for a re-send: ${String(err)}`);
        return json(502, { error: "Couldn't reach the payment provider. Try again in a minute." });
      }
      const licences = orders.filter((o) => earnsLicence(o, config.polar.productId)).map(issue);
      if (licences.length === 0) return done;
      // At most one re-send per address per day, however often the form is sent.
      const day = new Date(now()).toISOString().slice(0, 10);
      const idempotencyKey = `resend-${day}-${createHash("sha256").update(email.toLowerCase()).digest("hex")}`;
      try {
        // Polar matched the address exactly, so these are all the same buyer's.
        await mailer.send({ to: licences[0]!.email, ...licenceEmail(licences), idempotencyKey });
      } catch (err) {
        log(`Couldn't re-send licences: ${String(err)}`);
        return json(500, { error: "Couldn't send the email. Try again in a minute." });
      }
      return done;
    },
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

