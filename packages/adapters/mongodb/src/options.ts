import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import type { MongoClientOptions } from "mongodb";
import { TesseraError, type ConnectionConfig, type ConnectionField, type Endpoint } from "@tessera/core";

export type SslMode = "disable" | "require" | "verify-full";

export interface MongoSettings {
  /** A mongodb:// or mongodb+srv:// connection string; when set, the host fields are ignored. */
  url?: string;
  host: string;
  port: number;
  /** Where queries run (until `use`) and the tree opens; else the connection string's, else "test". */
  database?: string;
  user?: string;
  /** The database the user is defined in. */
  authSource?: string;
  sslMode?: SslMode;
  directConnection: boolean;
  readOnly: boolean;
  /** Connect here instead: the local end of an SSH tunnel to `tunnelTarget`. */
  via?: Endpoint;
}

const SSL_MODES: readonly SslMode[] = ["disable", "require", "verify-full"];
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export const connectionFields: ConnectionField[] = [
  {
    key: "url",
    kind: "text",
    label: "Connection string",
    placeholder: "mongodb+srv://user@cluster.example.net/app",
    help: "Optional. Used instead of the fields below. Type the password in the Password field, not here.",
    rejectsPassword: true,
  },
  { key: "host", kind: "text", label: "Host", placeholder: "localhost" },
  { key: "port", kind: "number", label: "Port", placeholder: "27017", min: 1, max: 65535 },
  { key: "database", kind: "text", label: "Database", placeholder: "test", help: "Where queries run until you `use` another." },
  { key: "user", kind: "text", label: "User" },
  { key: "authSource", kind: "text", label: "Auth database", placeholder: "admin", help: "The database the user was created in." },
  {
    key: "sslMode",
    kind: "select",
    label: "TLS",
    choices: [
      { value: "", label: "Automatic (on, except on this computer)" },
      { value: "disable", label: "Off" },
      { value: "require", label: "On, without checking the certificate" },
      { value: "verify-full", label: "On, with a verified certificate" },
    ],
  },
  {
    key: "directConnection",
    kind: "boolean",
    label: "Connect directly to this host",
    help: "Skip replica set discovery, e.g. when the members' names don't resolve from here.",
  },
];

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** Whether a connection string carries a password (user:password@), which belongs in the keychain instead. */
export function urlHasPassword(url: string): boolean {
  return /^mongodb(?:\+srv)?:\/\/[^@/]*:[^@/]*@/i.test(url);
}

export function parseSettings(config: ConnectionConfig): MongoSettings {
  const o = config.options;
  const url = text(o["url"]);
  if (url) {
    if (!/^mongodb(\+srv)?:\/\//i.test(url)) throw new TesseraError("invalid-input", "A connection string starts with mongodb:// or mongodb+srv://.");
    if (urlHasPassword(url)) {
      throw new TesseraError("invalid-input", "Remove the password from the connection string and type it in the Password field, so it's kept in the system keychain.");
    }
  }
  const host = text(o["host"]) ?? "localhost";
  if (/[/@,\s]/.test(host)) throw new TesseraError("invalid-input", "Host should be a name or address only. Use the connection string for several hosts.");
  const port = o["port"] === undefined ? 27017 : Number(o["port"]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TesseraError("invalid-input", "Port must be a whole number from 1 to 65535.");
  const sslMode = text(o["sslMode"]);
  if (sslMode !== undefined && !SSL_MODES.includes(sslMode as SslMode)) throw new TesseraError("invalid-input", `Unknown TLS mode "${sslMode}".`);
  const settings: MongoSettings = { host, port, directConnection: o["directConnection"] === true, readOnly: config.readOnly };
  if (url) settings.url = url;
  for (const key of ["database", "user", "authSource"] as const) {
    const v = text(o[key]);
    if (v) settings[key] = v;
  }
  if (sslMode) settings.sslMode = sslMode as SslMode;
  return settings;
}

/** "host:port" or the connection string's hosts, for messages. */
export function describeServer(s: MongoSettings): string {
  if (s.url) return s.url.replace(/^mongodb(\+srv)?:\/\/([^@/]*@)?/i, "").replace(/[/?].*$/, "");
  return `${s.host}:${s.port}`;
}

/** The user name: the setting, else the one in the connection string. */
function userOf(s: MongoSettings): string | undefined {
  if (s.user) return s.user;
  const m = s.url && /^mongodb(?:\+srv)?:\/\/([^@/:]+)@/i.exec(s.url);
  return m ? decodeURIComponent(m[1]!) : undefined;
}

export function clientConfig(s: MongoSettings, secret: string | undefined): { url: string; options: MongoClientOptions } {
  const options: MongoClientOptions = {
    appName: "Tessera",
    serverSelectionTimeoutMS: 10_000,
    connectTimeoutMS: 10_000,
    maxPoolSize: 5,
    ignoreUndefined: true,
  };
  const user = userOf(s);
  if (user && secret !== undefined) options.auth = { username: user, password: secret };
  if (s.authSource) options.authSource = s.authSource;

  // TLS: as chosen; automatically on for other computers. A connection string
  // without a choice keeps its own setting (mongodb+srv:// turns TLS on).
  const mode = s.sslMode ?? (s.url ? undefined : LOCAL_HOSTS.has(s.host.toLowerCase()) ? "disable" : "require");
  if (mode === "disable") options.tls = false;
  else if (mode === "require") Object.assign(options, { tls: true, tlsAllowInvalidCertificates: true, tlsAllowInvalidHostnames: true });
  else if (mode === "verify-full") options.tls = true;

  if (s.via) {
    // One server through the tunnel: discovering a replica set would return its members' own
    // addresses, which aren't reachable from here. TLS still checks the server's own name.
    const server = serverOf(s);
    Object.assign(options, { directConnection: true, ...(isIP(server.host) ? {} : { servername: server.host }) });
    options.checkServerIdentity = (_name, cert) => checkServerIdentity(server.host, cert);
    const local = `${s.via.host}:${s.via.port}`;
    return { url: s.url ? s.url.replace(AUTHORITY, (_all, scheme: string, user = "") => `${scheme}${user}${local}`) : `mongodb://${local}/`, options };
  }
  if (s.url) return { url: s.url, options };
  if (s.directConnection) options.directConnection = true;
  const host = s.host.includes(":") ? `[${s.host}]` : s.host;
  return { url: `mongodb://${host}:${s.port}/`, options };
}

/** A connection string's scheme, user and host list. */
const AUTHORITY = /^(mongodb(?:\+srv)?:\/\/)([^@/?]*@)?([^/?]*)/i;

/**
 * The one server an SSH tunnel forwards to: the host fields, or the only
 * host in the connection string. A tunnel reaches one address, so not a
 * mongodb+srv:// string or several hosts.
 */
/**
 * The hosts the settings connect to, for deciding whether the database is local. A
 * mongodb+srv:// string names a DNS record, not hosts, so it gives none (remote).
 */
export function serverHosts(s: MongoSettings): string[] {
  if (!s.url) return [s.host];
  if (/^mongodb\+srv:/i.test(s.url)) return [];
  return (AUTHORITY.exec(s.url)?.[3] ?? "")
    .split(",")
    .filter(Boolean)
    .map((h) => decodeURIComponent((/^\[([^\]]+)\]/.exec(h) ?? /^([^:]+)/.exec(h))?.[1] ?? h));
}

export function serverOf(s: MongoSettings): Endpoint {
  if (!s.url) return { host: s.host, port: s.port };
  const m = AUTHORITY.exec(s.url);
  if (/^mongodb\+srv:/i.test(s.url)) {
    throw new TesseraError("invalid-input", "A mongodb+srv:// connection string can't go through an SSH tunnel. Use the address of one server (mongodb://host:port) instead.");
  }
  const hosts = (m?.[3] ?? "").split(",").filter(Boolean);
  if (hosts.length !== 1) throw new TesseraError("invalid-input", "Only one server can be reached through an SSH tunnel. Leave just one host in the connection string.");
  const one = /^\[([^\]]+)\](?::(\d+))?$/.exec(hosts[0]!) ?? /^([^:]+)(?::(\d+))?$/.exec(hosts[0]!);
  if (!one) throw new TesseraError("invalid-input", `"${hosts[0]}" isn't a host and port.`);
  return { host: decodeURIComponent(one[1]!), port: one[2] ? Number(one[2]) : 27017 };
}
