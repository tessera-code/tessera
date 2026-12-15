import type { KeyObject } from "node:crypto";
import { signLicence } from "@tessera/licensing";
import type { PolarOrder } from "./polar.js";

export interface IssuedLicence {
  key: string;
  email: string;
  orderId: string;
}

/**
 * Whether `order` earns a licence: paid, for the licence product, with an email to send it to.
 * A refunded order doesn't (ADR 0002): a key already sent keeps working, because the app checks
 * keys offline, but the service won't hand it out again. A partial refund leaves it standing.
 */
export function earnsLicence(order: PolarOrder, productId: string): boolean {
  return order.paid && (order.status === "paid" || order.status === "partially_refunded") && order.product_id === productId && !!order.customer.email?.trim();
}

/**
 * The licence key for `order`. Ed25519 signatures are deterministic, so the same order always
 * gives the same key: re-sending a lost key needs no database.
 */
export function licenceFor(order: PolarOrder, signing: { keyId: string; privateKey: KeyObject }): IssuedLicence {
  const email = order.customer.email?.trim();
  if (!email) throw new Error(`Order ${order.id} has no customer email.`);
  const name = (order.billing_name ?? order.customer.name)?.trim();
  const key = signLicence(
    { id: order.id, keyId: signing.keyId, email, ...(name ? { name } : {}), issuedAt: new Date(order.created_at).toISOString() },
    signing.privateKey,
  );
  return { key, email, orderId: order.id };
}
