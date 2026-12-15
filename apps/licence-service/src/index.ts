export { readConfig, ConfigError, POLAR_API, type ServiceConfig } from "./config.js";
export { createHandlers, type Handlers, type Services } from "./handlers.js";
export { resendMailer, licenceEmail, EmailError, type Mailer, type EmailMessage } from "./email.js";
export { earnsLicence, licenceFor, type IssuedLicence } from "./issue.js";
export { PolarClient, PolarError, type PolarOrder } from "./polar.js";
export { verifyWebhook, WebhookError } from "./webhook.js";

import { readConfig } from "./config.js";
import { resendMailer } from "./email.js";
import { createHandlers, type Handlers } from "./handlers.js";
import { PolarClient } from "./polar.js";

/** The handlers wired to the real Polar and Resend, from the service's settings. */
export function handlersFromEnv(env: Readonly<Record<string, string | undefined>>, log?: (message: string) => void): Handlers {
  const config = readConfig(env);
  return createHandlers({
    config,
    polar: new PolarClient(config.polar.apiBase, config.polar.accessToken),
    mailer: resendMailer(config.email),
    ...(log ? { log } : {}),
  });
}
