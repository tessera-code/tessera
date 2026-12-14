// The pricing page's settings live in src/config/pricing.json, so changing the price or the
// checkout link is a one-line edit (ADR 0002):
//   "price": the licence price as a number, e.g. 49, or null until it's decided.
//   "currency": an ISO 4217 code such as "USD" or "EUR".
//   "checkoutUrl": the payment provider's checkout page, or null until there is one.

export interface PricingConfig {
  price: number | null;
  currency: string;
  checkoutUrl: string | null;
}

/** Checks the settings, so a typo fails the build instead of showing a broken page. */
export function readPricing(raw: unknown): PricingConfig {
  if (typeof raw !== "object" || raw === null) throw new Error("pricing.json must hold an object.");
  const { price, currency, checkoutUrl } = raw as Record<string, unknown>;
  if (price !== null && (typeof price !== "number" || !Number.isFinite(price) || price <= 0)) {
    throw new Error(`pricing.json: "price" must be a positive number or null (got ${JSON.stringify(price)}).`);
  }
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw new Error(`pricing.json: "currency" must be a three-letter code such as "USD" (got ${JSON.stringify(currency)}).`);
  }
  if (checkoutUrl !== null && (typeof checkoutUrl !== "string" || !/^https:\/\//.test(checkoutUrl))) {
    throw new Error(`pricing.json: "checkoutUrl" must be an https:// address or null (got ${JSON.stringify(checkoutUrl)}).`);
  }
  return { price, currency, checkoutUrl };
}

/** "$49" or "€49.50"; whole amounts without decimals. */
export function formatPrice(price: number, currency: string): string {
  const whole = Number.isInteger(price);
  return new Intl.NumberFormat("en", {
    style: "currency",
    currency,
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(price);
}
