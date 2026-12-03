import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { TesseraError, type ConnectionConfig, type ConnectionField } from "@tessera/core";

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
  }

  const settings: OracleSettings = { connectString, display, readOnly: config.readOnly };
  const user = text(o["user"]);
  if (user) settings.user = user;
  if (privilege) settings.privilege = privilege;
  const wallet = text(o["wallet"]);
  if (wallet) settings.wallet = wallet;
  return settings;
}

/** The wallet folder: the path itself when it's a folder, else the folder holding it. */
export async function walletFolder(path: string): Promise<string> {
  try {
    return (await stat(path)).isDirectory() ? path : dirname(path);
  } catch {
    throw new TesseraError("invalid-input", `The wallet "${path}" doesn't exist. Choose a file in the unzipped wallet folder.`);
  }
}
