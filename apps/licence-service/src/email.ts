import type { IssuedLicence } from "./issue.js";

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  /** The same key within 24 hours sends the email only once (webhook retries, repeated requests). */
  idempotencyKey: string;
}

export interface Mailer {
  send(message: EmailMessage): Promise<void>;
}

export class EmailError extends Error {
  override name = "EmailError";
}

/** Sends email through Resend's API. */
export function resendMailer(options: { apiKey: string; from: string; replyTo?: string }, fetchFn: typeof fetch = fetch): Mailer {
  return {
    async send({ to, subject, text, idempotencyKey }) {
      const response = await fetchFn("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ from: options.from, to: [to], subject, text, ...(options.replyTo ? { reply_to: options.replyTo } : {}) }),
      });
      // 409: this idempotency key already sent an email today, so there is nothing more to do.
      if (response.status === 409) return;
      if (!response.ok) throw new EmailError(`Resend answered ${response.status}.`);
    },
  };
}

/** The email carrying one or more licence keys (more when someone bought more than once). */
export function licenceEmail(licences: readonly IssuedLicence[]): { subject: string; text: string } {
  const many = licences.length > 1;
  const keys = licences.map((l) => l.key).join("\n\n");
  return {
    subject: many ? "Your Tessera licence keys" : "Your Tessera licence key",
    text: [
      "Thank you for buying Tessera.",
      "",
      many ? "Your licence keys:" : "Your licence key:",
      "",
      keys,
      "",
      "To use it, open Tessera, go to Settings → Licence, and paste the key. It works offline, on any of your computers, and never expires.",
      "",
      "Keep this email. If you lose it, you can have the key sent again from the Tessera website.",
    ].join("\n"),
  };
}
