# 0003: Selling licences: Polar, Azure and Resend

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

ADR 0002 left the payment provider open. Issue #28 turns a purchase into a signed licence key
(the `TESSERA1.…` format from #27) that reaches the buyer, and lets a buyer who lost it get it
again.

## Decisions

- **Polar sells the licence**, as merchant of record: it is the seller, collects sales tax and
  VAT, and handles refunds and chargebacks. Its fee is about 5% + 50¢ a sale, with no monthly
  fee. Lemon Squeezy and Paddle cost about the same; Polar is built for open-source developer
  tools and is open source itself. Polar's own licence-key feature isn't used: Tessera's keys
  are signed so the app can check them offline.
- **A small licence service** (`apps/licence-service`) does the rest. It runs as the API of the
  website's Azure Static Web App (#37), so the website and the service are hosted in one place.
  - Polar sends an `order.paid` webhook; the service checks Polar's signature, signs the
    licence and emails it to the buyer.
  - The website's thank-you page asks the service for the key of its checkout and shows it.
  - A "lost my key" form has the service email a buyer's keys to their own address again.
- **Email goes through Resend** (free for 3,000 emails a month).
- **Nothing is stored.** An Ed25519 signature is deterministic, so the same order always gives
  the same key. The service asks Polar for the order whenever it needs a key; there is no
  database to run or back up.
- **Refunds:** a refunded order's key stays valid, because the app checks keys offline and
  can't learn about the refund. The service no longer hands that key out.
- **Secrets** live only in the Static Web App's settings: the private signing key, Polar's
  access token and webhook secret, and the Resend key. The private key is made on a
  developer's own computer (`pnpm --filter @tessera/licence-service keygen`) and is never
  committed; only its public key goes into the app (`TRUSTED_KEYS`).

## Consequences

- Polar takes about 5% of each sale, plus currency and international-card surcharges.
- A leaked private key lets anyone make licence keys. The remedy is a new key: new licences use
  it, and a later app release stops trusting the old one, which also invalidates genuine
  licences made with it, so they would need re-sending with the new key.
- The service depends on Polar's API being up for the thank-you page and re-sends. If the
  email fails, Polar retries the webhook; the email has an idempotency key so it isn't sent
  twice.
- Switching provider later means replacing `polar.ts` and the webhook check, not the keys.
