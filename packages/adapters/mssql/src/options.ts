import type { config as PoolConfig } from "mssql";
import { TesseraError, type ConnectionConfig, type ConnectionField, type Endpoint } from "@tessera/core";

export type SslMode = "disable" | "require" | "verify-full";
export type AuthMethod = "sql" | "ntlm" | "entra-default" | "entra-service-principal";

export interface MssqlSettings {
  host: string;
  port: number;
  /** A named instance (found through SQL Server Browser); the port is then ignored. */
  instance?: string;
  /** The database to connect to; else the login's default database. */
  database?: string;
  auth: AuthMethod;
  /** The login, the Windows account (DOMAIN\user), or the service principal's client ID. */
  user?: string;
  /** Microsoft Entra tenant, for service principals. */
  tenantId?: string;
  sslMode: SslMode;
  readOnly: boolean;
  /** Connect here instead: the local end of an SSH tunnel to host:port. */
  via?: Endpoint;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "."]);
const SSL_MODES: readonly SslMode[] = ["disable", "require", "verify-full"];
const AUTH_METHODS: readonly AuthMethod[] = ["sql", "ntlm", "entra-default", "entra-service-principal"];

export const connectionFields: ConnectionField[] = [
  { key: "host", kind: "text", label: "Host", required: true, placeholder: "localhost" },
  { key: "port", kind: "number", label: "Port", placeholder: "1433", min: 1, max: 65535 },
  { key: "instance", kind: "text", label: "Instance", placeholder: "Default instance", help: "For a named instance such as SQLEXPRESS. The port is then found automatically." },
  { key: "database", kind: "text", label: "Database", placeholder: "Login's default" },
  {
    key: "auth",
    kind: "select",
    label: "Authentication",
    choices: [
      { value: "", label: "SQL Server login" },
      { value: "ntlm", label: "Windows account (NTLM): DOMAIN\\user" },
      { value: "entra-default", label: "Microsoft Entra ID: Azure CLI or environment sign-in" },
      { value: "entra-service-principal", label: "Microsoft Entra ID: service principal (client secret as password)" },
    ],
  },
  { key: "user", kind: "text", label: "User", help: "The login, DOMAIN\\user for Windows, or the client ID of a service principal." },
  { key: "tenantId", kind: "text", label: "Tenant ID", help: "Only for service principals." },
  {
    key: "sslMode",
    kind: "select",
    label: "Encryption",
    choices: [
      { value: "", label: "Automatic (verified, except on this computer)" },
      { value: "disable", label: "Off" },
      { value: "require", label: "On, without checking the certificate" },
      { value: "verify-full", label: "On, with a verified certificate" },
    ],
  },
];

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function parseSettings(config: ConnectionConfig): MssqlSettings {
  const o = config.options;
  const host = text(o["host"]);
  if (!host) throw new TesseraError("invalid-input", "Enter the server's host name or address.");
  const port = o["port"] === undefined ? 1433 : Number(o["port"]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TesseraError("invalid-input", "Port must be a whole number from 1 to 65535.");
  const auth = (text(o["auth"]) ?? "sql") as AuthMethod;
  if (!AUTH_METHODS.includes(auth)) throw new TesseraError("invalid-input", `Unknown authentication "${auth}".`);
  const sslText = text(o["sslMode"]);
  if (sslText !== undefined && !SSL_MODES.includes(sslText as SslMode)) throw new TesseraError("invalid-input", `Unknown encryption mode "${sslText}".`);
  const sslMode = (sslText as SslMode | undefined) ?? (LOCAL_HOSTS.has(host.toLowerCase()) ? "require" : "verify-full");
  const settings: MssqlSettings = { host, port, auth, sslMode, readOnly: config.readOnly };
  for (const key of ["instance", "database", "user", "tenantId"] as const) {
    const v = text(o[key]);
    if (v) settings[key] = v;
  }
  if (auth === "entra-service-principal" && (!settings.user || !settings.tenantId)) {
    throw new TesseraError("invalid-input", "A service principal needs its client ID (as the user) and the tenant ID.");
  }
  return settings;
}

/** The server an SSH tunnel forwards to. A named instance's port is looked up over UDP, which a tunnel can't carry. */
export function tunnelTarget(config: ConnectionConfig): Endpoint {
  const s = parseSettings(config);
  if (s.instance) {
    throw new TesseraError("invalid-input", "A named instance can't be reached through an SSH tunnel, because its port is looked up over UDP. Leave Instance empty and enter the instance's port.");
  }
  return { host: s.host, port: s.port };
}

/** "host:port" or "host\instance", for messages. */
export function describeServer(s: MssqlSettings): string {
  return s.instance ? `${s.host}\\${s.instance}` : `${s.host}:${s.port}`;
}

/** The mssql pool configuration. `secret`: the password or client secret from the keychain. */
export function poolConfig(s: MssqlSettings, secret: string | undefined, pool: { max: number; requestTimeout: number }): PoolConfig {
  const config: PoolConfig = {
    server: s.via?.host ?? s.host,
    ...(s.via ? { port: s.via.port } : s.instance ? {} : { port: s.port }),
    ...(s.database ? { database: s.database } : {}),
    connectionTimeout: 15_000,
    requestTimeout: pool.requestTimeout,
    pool: { max: pool.max, min: 0, idleTimeoutMillis: 60_000 },
    // Dates come back as UTC so the adapter can write the server's values out exactly.
    options: {
      appName: "Tessera",
      encrypt: s.sslMode !== "disable",
      trustServerCertificate: s.sslMode === "require",
      useUTC: true,
      enableArithAbort: true,
      ...(s.instance ? { instanceName: s.instance } : {}),
      // Through an SSH tunnel: TLS (its SNI and the certificate check) still uses the server's own name.
      ...(s.via ? { serverName: s.host } : {}),
    },
  };
  switch (s.auth) {
    case "sql":
      if (s.user) config.user = s.user;
      if (secret !== undefined) config.password = secret;
      break;
    case "ntlm": {
      const [domain, name] = s.user?.includes("\\") ? s.user.split("\\", 2) : ["", s.user ?? ""];
      config.authentication = { type: "ntlm", options: { domain: domain ?? "", userName: name ?? "", password: secret ?? "" } };
      break;
    }
    case "entra-default":
      config.authentication = { type: "azure-active-directory-default", options: {} } as never;
      break;
    case "entra-service-principal":
      config.authentication = {
        type: "azure-active-directory-service-principal-secret",
        options: { clientId: s.user ?? "", clientSecret: secret ?? "", tenantId: s.tenantId ?? "" },
      } as never;
      break;
  }
  return config;
}
