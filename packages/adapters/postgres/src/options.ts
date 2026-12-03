import { isIP } from "node:net";
import { checkServerIdentity, type ConnectionOptions } from "node:tls";
import type { PoolConfig } from "pg";
import { TesseraError, type ConnectionConfig, type ConnectionField, type Endpoint } from "@tessera/core";

export type SslMode = "disable" | "require" | "verify-full";

/** The connection options this adapter understands (`ConnectionConfig.options`). */
export interface PostgresSettings {
  host: string;
  port: number;
  /** The database to connect to first; other databases on the server open on demand. */
  database: string;
  user: string;
  /**
   * - `disable`: no TLS.
   * - `require`: TLS, without checking the certificate (like libpq's `require`).
   * - `verify-full`: TLS, and the certificate must be valid for the host.
   * Defaults to `disable` for localhost and `require` everywhere else, so a
   * password is never sent unencrypted over a network by default.
   */
  sslMode: SslMode;
  /**
   * From the connection's read-only switch: every session starts with
   * `default_transaction_read_only = on`, so the server itself refuses writes.
   */
  readOnly: boolean;
  /** Connect here instead: the local end of an SSH tunnel to host:port. */
  via?: Endpoint;
}

/** The connection form. Empty fields fall back to the defaults in `parseSettings`. */
export const connectionFields: ConnectionField[] = [
  { key: "host", kind: "text", label: "Host", placeholder: "localhost", required: true },
  { key: "port", kind: "number", label: "Port", placeholder: "5432", min: 1, max: 65535 },
  {
    key: "database",
    kind: "text",
    label: "Database",
    placeholder: "postgres",
    help: "The database to open first. Other databases on the server open when you expand them.",
  },
  { key: "user", kind: "text", label: "User", placeholder: "postgres" },
  {
    key: "sslMode",
    kind: "select",
    label: "SSL",
    choices: [
      { value: "", label: "Automatic (off for this computer, required otherwise)" },
      { value: "disable", label: "Off" },
      { value: "require", label: "Required, without checking the certificate" },
      { value: "verify-full", label: "Required, and the certificate must be valid" },
    ],
  },
];

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const SSL_MODES: readonly SslMode[] = ["disable", "require", "verify-full"];

export function parseSettings(config: ConnectionConfig): PostgresSettings {
  const o = config.options;
  const host = typeof o["host"] === "string" ? o["host"].trim() : "";
  if (!host) throw new TesseraError("invalid-input", "Enter the server's host name.");

  const port = o["port"] === undefined || o["port"] === "" ? 5432 : Number(o["port"]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TesseraError("invalid-input", "The port must be a number from 1 to 65535.");

  const database = typeof o["database"] === "string" && o["database"].trim() ? o["database"].trim() : "postgres";
  const user = typeof o["user"] === "string" && o["user"].trim() ? o["user"].trim() : "postgres";

  const sslMode = o["sslMode"] ?? (LOCAL_HOSTS.has(host.toLowerCase()) ? "disable" : "require");
  if (!SSL_MODES.includes(sslMode as SslMode)) {
    throw new TesseraError("invalid-input", `SSL mode must be one of: ${SSL_MODES.join(", ")}.`);
  }
  return { host, port, database, user, sslMode: sslMode as SslMode, readOnly: config.readOnly };
}

/** node-postgres settings for one database on the server. */
export function poolConfig(settings: PostgresSettings, secret: string | undefined, database: string): PoolConfig {
  return {
    host: settings.via?.host ?? settings.host,
    port: settings.via?.port ?? settings.port,
    database,
    user: settings.user,
    ...(secret === undefined ? {} : { password: secret }),
    ssl:
      settings.sslMode === "disable"
        ? false
        : { rejectUnauthorized: settings.sslMode === "verify-full", ...(settings.via ? tunnelTls(settings.host) : {}) },
    application_name: "Tessera",
    ...(settings.readOnly ? { options: "-c default_transaction_read_only=on" } : {}),
    connectionTimeoutMillis: 15_000,
    idleTimeoutMillis: 60_000,
    max: 4,
  };
}

/**
 * TLS through an SSH tunnel: the socket goes to the tunnel's local port, but
 * the certificate is the server's, so send its host name (SNI, which some
 * hosted services route by) and check the certificate against it.
 */
export function tunnelTls(host: string): ConnectionOptions {
  return { ...(isIP(host) ? {} : { servername: host }), checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert) };
}

export function describeServer(settings: PostgresSettings): string {
  return `${settings.host}:${settings.port}`;
}
