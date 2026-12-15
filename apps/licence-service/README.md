# Licence service

Turns a Polar purchase into a signed Tessera licence key and emails it to the buyer
([ADR 0003](../../docs/adr/0003-licence-service.md)). It stores nothing: keys are made again
from Polar's orders whenever they're needed.

| Endpoint | Called by | Does |
|---|---|---|
| `POST /api/webhook` | Polar, on `order.paid` | Checks Polar's signature, emails the licence key |
| `GET /api/claim?checkout_id=…` | The website's thank-you page | Returns the key for that checkout once it's paid |
| `POST /api/resend` `{"email": "…"}` | The website's "lost my key" form | Emails that buyer's keys to them again |

The handlers in `src/handlers.ts` use the standard Fetch API `Request` and `Response`, so the
code doesn't depend on where it's hosted. It is meant to run as the API of the website's Azure
Static Web App (#37).

## Settings

Set these in the host's secret settings (in Azure: the Static Web App's *Environment
variables*). Never put them in a file in this repository.

| Setting | Value |
|---|---|
| `POLAR_ACCESS_TOKEN` | A Polar organization access token with `orders:read` and `customers:read` |
| `POLAR_WEBHOOK_SECRET` | The webhook endpoint's `whsec_…` secret, from Polar |
| `POLAR_PRODUCT_ID` | The id of the Tessera licence product in Polar |
| `POLAR_SANDBOX` | `true` to use Polar's sandbox for test purchases; leave out for real sales |
| `LICENCE_KEY_ID` | The key id printed by `keygen` |
| `LICENCE_PRIVATE_KEY` | The private key printed by `keygen` (one line, `\n` for line breaks) |
| `RESEND_API_KEY` | A Resend API key with permission to send |
| `EMAIL_FROM` | e.g. `Tessera <licences@your-domain>`, on a domain verified in Resend |
| `EMAIL_REPLY_TO` | Optional: where replies to the licence email go |

## Setting up

1. **Signing key.** On your own computer, run `pnpm --filter @tessera/licence-service keygen`.
   Copy the private key straight into the `LICENCE_PRIVATE_KEY` setting and don't save it
   anywhere else in plain text. Put the public key line into `TRUSTED_KEYS` in
   `packages/licensing/src/keys.ts`, in a pull request.
2. **Polar.** Create a one-time product for the licence, and note its id. Create an
   organization access token. Add a webhook endpoint pointing at `https://<site>/api/webhook`,
   for the `order.paid` event, and copy its secret. Set the checkout's success URL to
   `https://<site>/thank-you?checkout_id={CHECKOUT_ID}`.
3. **Resend.** Verify the sending domain and create an API key.
4. Try a purchase in Polar's sandbox (`POLAR_SANDBOX=true`, with sandbox token, product and
   webhook) and check that the key unlocks the app. Then switch to the real values.

## Developing

```
pnpm --filter @tessera/licence-service test
```
