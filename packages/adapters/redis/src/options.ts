import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import type { RedisOptions } from "ioredis";
import { TesseraError, type ConnectionConfig, type ConnectionField, type Endpoint } from "@tessera/core";

export type SslMode = "disable" | "require" | "verify-full";

export interface RedisSettings {
  host: string;
  port: number;
  /** The database the query editor starts in, and the tree shows first. */
  database: number;
  user?: string;
  sslMode: SslMode;
  readOnly: boolean;
  name: string;
  /** Connect here instead: the local end of an SSH tunnel to host:port. */
  via?: Endpoint;
}

const SSL_MODES: readonly SslMode[] = ["disable", "require", "verify-full"];

export const connectionFields: ConnectionField[] = [
  {
    key: "url",
    kind: "text",
    label: "Connection URL",
    placeholder: "rediss://user@cache.example.com:6380/0",
    help: "Optional. Used instead of the fields below. Type the password in the Password field, not here.",
    rejectsPassword: true,
  },
  { key: "host", kind: "text", label: "Host", placeholder: "localhost" },
  { key: "port", kind: "number", label: "Port", placeholder: "6379", min: 1, max: 65535 },
  { key: "database", kind: "number", label: "Database", placeholder: "0", min: 0, max: 1023, help: "The numbered database the query editor starts in." },
  { key: "user", kind: "text", label: "User", placeholder: "default", help: "For servers with access control lists (Redis 6 and later). Leave empty to sign in with a password only." },
  {
    key: "sslMode",
    kind: "select",
    label: "TLS",
    choices: [
      { value: "", label: "Off" },
      { value: "require", label: "On, without checking the certificate" },
      { value: "verify-full", label: "On, with a verified certificate" },
    ],
  },
];

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/**
 * Settings from a saved connection. A `url` (redis:// or rediss://) fills in
 * host, port, database, user and TLS; it must not carry a password.
 */
export function parseSettings(config: ConnectionConfig): RedisSettings {
  const o = config.options;
  const url = text(o["url"]);
  let host = text(o["host"]) ?? "localhost";
  let port = o["port"] === undefined ? 6379 : Number(o["port"]);
  let database = o["database"] === undefined ? 0 : Number(o["database"]);
  let user = text(o["user"]);
  let sslMode = (text(o["sslMode"]) ?? "disable") as SslMode;
  if (url) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new TesseraError("invalid-input", "The connection URL isn't valid. It looks like redis://host:6379/0.");
    }
    if (u.protocol !== "redis:" && u.protocol !== "rediss:") throw new TesseraError("invalid-input", "A connection URL starts with redis:// or rediss://.");
    if (u.password) {
      throw new TesseraError("invalid-input", "Remove the password from the connection URL and type it in the Password field, so it's kept in the system keychain.");
    }
    host = u.hostname.replace(/^\[|\]$/g, "") || "localhost";
    port = u.port ? Number(u.port) : 6379;
    const db = u.pathname.replace(/^\//, "");
    if (db) database = Number(db);
    if (u.username) user = decodeURIComponent(u.username);
    if (u.protocol === "rediss:" && sslMode === "disable") sslMode = "verify-full";
  }
  if (/[/@\s]/.test(host)) throw new TesseraError("invalid-input", "Host should be a name or address only.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TesseraError("invalid-input", "Port must be a whole number from 1 to 65535.");
  if (!Number.isInteger(database) || database < 0) throw new TesseraError("invalid-input", "Database must be a number: 0, 1, 2, …");
  if (!SSL_MODES.includes(sslMode)) throw new TesseraError("invalid-input", `Unknown TLS mode "${sslMode}".`);
  const settings: RedisSettings = { host, port, database, sslMode, readOnly: config.readOnly, name: config.name };
  if (user) settings.user = user;
  return settings;
}

/** "host:port", for messages. */
export function describeServer(s: RedisSettings): string {
  return `${s.host.includes(":") ? `[${s.host}]` : s.host}:${s.port}`;
}

/**
 * ioredis options for one connection. Nothing reconnects or queues behind
 * the app's back: a dropped connection fails the next call, and the app
 * offers to connect again.
 */
export function clientOptions(s: RedisSettings, secret: string | undefined, database = s.database): RedisOptions {
  const options: RedisOptions = {
    host: s.via?.host ?? s.host,
    port: s.via?.port ?? s.port,
    db: database,
    // RESP2: every server since Redis 2 speaks it, and replies keep the same shapes.
    protocol: 2,
    lazyConnect: true,
    connectTimeout: 10_000,
    retryStrategy: () => null,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    // The ready check runs INFO, which access lists may deny.
    enableReadyCheck: false,
    disableClientInfo: true,
    // Replies keep integers beyond 2^53 exact; adapters turn safe ones back into numbers.
    stringNumbers: true,
    autoResubscribe: false,
    autoResendUnfulfilledCommands: false,
    maintNotifications: "disabled",
  };
  if (s.user) options.username = s.user;
  if (secret !== undefined && secret !== "") options.password = secret;
  if (s.sslMode !== "disable") {
    // Certificates name hosts, not addresses, so there's no server name to send for an IP.
    options.tls = { ...(isIP(s.host) ? {} : { servername: s.host }), ...(s.sslMode === "require" ? { rejectUnauthorized: false } : {}) };
    // Through an SSH tunnel the socket goes to its local port; the certificate is still the server's.
    if (s.via) options.tls.checkServerIdentity = (_name, cert) => checkServerIdentity(s.host, cert);
  }
  return options;
}
