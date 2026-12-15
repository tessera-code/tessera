// Talks to the licence service (apps/licence-service), which runs as this site's API under /api.

export const LICENCE_API = "/api";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The checkout id Polar adds to the thank-you page's address, or undefined. */
export function checkoutIdFrom(search: string): string | undefined {
  const id = new URLSearchParams(search).get("checkout_id")?.trim();
  return id && UUID.test(id) ? id : undefined;
}

export type ClaimResult =
  | { status: "ready"; key: string; email: string }
  /** The payment hasn't come through yet after waiting: the key will arrive by email. */
  | { status: "pending" }
  | { status: "error"; message: string };

export interface ClaimOptions {
  fetchFn?: typeof fetch;
  /** How often to ask, and how long to wait in between. About a minute by default. */
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Asks the licence service for the key of a checkout. The order appears a few seconds after
 * the payment, so it asks again while the answer is "pending".
 */
export async function claimLicence(checkoutId: string, options: ClaimOptions = {}): Promise<ClaimResult> {
  const { fetchFn = fetch, attempts = 20, delayMs = 3000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = options;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response: Response;
    try {
      response = await fetchFn(`${LICENCE_API}/claim?checkout_id=${encodeURIComponent(checkoutId)}`, { headers: { Accept: "application/json" } });
    } catch {
      return { status: "error", message: "Couldn't reach the licence service." };
    }
    if (response.status === 200) {
      const body = (await response.json()) as { key?: unknown; email?: unknown };
      if (typeof body.key === "string" && typeof body.email === "string") return { status: "ready", key: body.key, email: body.email };
      return { status: "error", message: "The licence service gave an unexpected answer." };
    }
    if (response.status !== 202) return { status: "error", message: await errorText(response) };
    if (attempt < attempts) await sleep(delayMs);
  }
  return { status: "pending" };
}

export type ResendResult = { ok: true } | { ok: false; message: string };

/** Asks the licence service to email the keys bought with `email` to that address again. */
export async function requestResend(email: string, fetchFn: typeof fetch = fetch): Promise<ResendResult> {
  let response: Response;
  try {
    response = await fetchFn(`${LICENCE_API}/resend`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ email: email.trim() }),
    });
  } catch {
    return { ok: false, message: "Couldn't reach the licence service. Check your connection and try again." };
  }
  return response.ok ? { ok: true } : { ok: false, message: await errorText(response) };
}

async function errorText(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch {
    // Not JSON: fall through.
  }
  return `The licence service answered ${response.status}. Try again in a minute.`;
}
