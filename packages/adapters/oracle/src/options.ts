import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { TesseraError, type ConnectionConfig, type ConnectionField, type Endpoint } from "@tessera/core";

export type Privilege = "SYSDBA" | "SYSOPER";

export interface OracleSettings {
  /**
   * What oracledb connects to: an Easy Connect string ([tcps://]host:port/service),
   * a connect descriptor, or a tnsnames.ora alias.
   */
  connectString: string;
  /** For messages: host:port/service, or the connect string as given. */
  display: string;
  user?: string;
  privilege?: Privilege;
  /** The wallet folder (or a file in it), for mutual TLS and tnsnames.ora aliases. */
  wallet?: string;
  readOnly: boolean;
  /** The server, when it was given as host, port and service rather than a connect string. */
  server?: { host: string; port: number; service?: string; tls: boolean };
}

export const connectionFields: ConnectionField[] = [
  { key: "host", kind: "text", label: "Host", placeholder: "localhost" },
  { key: "port", kind: "number", label: "Port", placeholder: "1521", min: 1, max: 65535 },
  { key: "serviceName", kind: "text", label: "Service name", placeholder: "e.g. FREEPDB1 or ORCLPDB1", help: "The database's service name, not its SID." },
  {
    key: "connectString",
    kind: "text",
    label: "Connect string",
    placeholder: "Instead of host, port and service",
    help: "Easy Connect (tcps://host:2484/service), a connect descriptor, or an alias from the wallet's tnsnames.ora.",
    rejectsPassword: true,
  },
  { key: "user", kind: "text", label: "User", required: true },
  {
    key: "privilege",
    kind: "select",
    label: "Role",
    choices: [
      { value: "", label: "Normal" },
      { value: "SYSDBA", label: "SYSDBA" },
      { value: "SYSOPER", label: "SYSOPER" },
    ],
  },
  {
    key: "sslMode",
    kind: "select",
    label: "Encryption",
    choices: [
      { value: "", label: "Off" },
      { value: "verify-full", label: "TLS (tcps), with a verified certificate" },
    ],
  },
  {
    key: "wallet",
    kind: "file",
    label: "Wallet",
    placeholder: "None",
    help: "For mutual TLS (e.g. Autonomous Database): any file in the unzipped wallet folder, such as ewallet.pem. Its tnsnames.ora aliases can then be used as the connect string.",
    filters: [{ name: "Oracle wallet files", extensions: ["pem", "ora", "sso", "p12"] }],
  },
];

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function parseSettings(config: ConnectionConfig): OracleSettings {
  const o = config.options;
  const given = text(o["connectString"]);
  const privilege = text(o["privilege"]);
  if (privilege !== undefined && privilege !== "SYSDBA" && privilege !== "SYSOPER") throw new TesseraError("invalid-input", `Unknown role "${privilege}".`);
  const sslMode = text(o["sslMode"]);
  if (sslMode !== undefined && sslMode !== "verify-full") throw new TesseraError("invalid-input", `Unknown encryption mode "${sslMode}".`);

  let connectString: string;
  let display: string;
  let server: OracleSettings["server"];
  if (given) {
    if (/\/\/[^/@\s]*:[^/@\s]*@/.test(given) || /\bpassword\s*=/i.test(given)) {
      throw new TesseraError("invalid-input", "Leave the password out of the connect string; enter it in the password field.");
    }
    connectString = given;
    display = given.length > 80 ? `${given.slice(0, 77)}…` : given;
  } else {
    const host = text(o["host"]);
    if (!host) throw new TesseraError("invalid-input", "Enter the server's host name or address, or a connect string.");
    const port = o["port"] === undefined ? 1521 : Number(o["port"]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TesseraError("invalid-input", "Port must be a whole number from 1 to 65535.");
    const service = text(o["serviceName"]);
    const address = `${host.includes(":") ? `[${host}]` : host}:${port}${service ? `/${service}` : ""}`;
    connectString = `${sslMode ? "tcps://" : ""}${address}`;
    display = address;
    server = { host, port, ...(service ? { service } : {}), tls: sslMode !== undefined };
  }

  const settings: OracleSettings = { connectString, display, readOnly: config.readOnly, ...(server ? { server } : {}) };
  const user = text(o["user"]);
  if (user) settings.user = user;
  if (privilege) settings.privilege = privilege;
  const wallet = text(o["wallet"]);
  if (wallet) settings.wallet = wallet;
  return settings;
}

/**
 * The hosts the settings connect to, for deciding whether the database is local: the host
 * field, every HOST= of a connect descriptor, or the hosts of an Easy Connect string. A
 * tnsnames.ora alias names no host here, so it gives none (remote).
 */
export function serverHosts(s: OracleSettings): string[] {
  if (s.server) return [s.server.host];
  const descriptor = [...s.connectString.matchAll(/\(\s*HOST\s*=\s*([^)\s]+)\s*\)/gi)].map((m) => m[1]!);
  if (descriptor.length > 0 || s.connectString.includes("(")) return descriptor;
  const easy = /^(?:tcps?:\/\/)?([^/?]+)/i.exec(s.connectString.trim());
  if (!easy || !/[:/]/.test(s.connectString)) return [];
  return easy[1]!.split(",").map((h) => (/^\[([^\]]+)\]/.exec(h) ?? /^([^:]+)/.exec(h))?.[1] ?? h);
}

/**
 * The server an SSH tunnel forwards to. Only for host, port and service:
 * a connect string can name several addresses, and TLS (TCPS) checks the
 * certificate against the host in the connect string, which through a
 * tunnel is the tunnel's local address.
 */
export function tunnelTarget(config: ConnectionConfig): Endpoint {
  const { server } = parseSettings(config);
  if (!server) throw new TesseraError("invalid-input", "A connect string can't go through an SSH tunnel. Enter the host, port and service name instead.");
  if (server.tls) {
    throw new TesseraError("invalid-input", "Encrypted (TCPS) connections can't go through an SSH tunnel yet. Turn off encryption: the tunnel encrypts the connection as far as the SSH server.");
  }
  return { host: server.host, port: server.port };
}

/** The connect string for reaching the server through an SSH tunnel's local end. */
export function tunnelConnectString(settings: OracleSettings, via: Endpoint): string {
  const service = settings.server?.service;
  return `${via.host}:${via.port}${service ? `/${service}` : ""}`;
}

/** The wallet folder: the path itself when it's a folder, else the folder holding it. */
export async function walletFolder(path: string): Promise<string> {
  try {
    return (await stat(path)).isDirectory() ? path : dirname(path);
  } catch {
    throw new TesseraError("invalid-input", `The wallet "${path}" doesn't exist. Choose a file in the unzipped wallet folder.`);
  }
}
