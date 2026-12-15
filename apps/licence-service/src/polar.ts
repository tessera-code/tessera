/** The parts of a Polar order the service uses (API version 2026-10). */
export interface PolarOrder {
  id: string;
  created_at: string;
  /** draft, pending, paid, refunded, partially_refunded or void. */
  status: string;
  paid: boolean;
  product_id: string | null;
  checkout_id: string | null;
  billing_name: string | null;
  customer: { email: string | null; name: string | null };
}

export class PolarError extends Error {
  override name = "PolarError";
}

type Fetch = typeof fetch;

/** The few Polar API calls the service makes, with an organization access token. */
export class PolarClient {
  constructor(
    private readonly apiBase: string,
    private readonly accessToken: string,
    private readonly fetchFn: Fetch = fetch,
  ) {}

  /** The orders a checkout produced (normally one; none while the payment is still going through). */
  ordersForCheckout(checkoutId: string): Promise<PolarOrder[]> {
    return this.list<PolarOrder>("/v1/orders/", { checkout_id: checkoutId, limit: "10" });
  }

  /** The orders of every customer with this exact email, for one product. */
  async ordersForEmail(email: string, productId: string): Promise<PolarOrder[]> {
    const customers = await this.list<{ id: string }>("/v1/customers/", { email, limit: "10" });
    const orders = await Promise.all(customers.map((c) => this.list<PolarOrder>("/v1/orders/", { customer_id: c.id, product_id: productId, limit: "100" })));
    return orders.flat();
  }

  private async list<T>(path: string, query: Record<string, string>): Promise<T[]> {
    const url = `${this.apiBase}${path}?${new URLSearchParams(query).toString()}`;
    const response = await this.fetchFn(url, { headers: { Authorization: `Bearer ${this.accessToken}`, Accept: "application/json" } });
    if (!response.ok) throw new PolarError(`Polar answered ${response.status} for ${path}.`);
    const body = (await response.json()) as { items?: unknown };
    if (!Array.isArray(body.items)) throw new PolarError(`Polar's answer for ${path} has no items.`);
    return body.items as T[];
  }
}
