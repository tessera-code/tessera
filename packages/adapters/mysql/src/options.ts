import { connect, type Socket } from "node:net";
import type { ConnectionOptions } from "mysql2";
import { TesseraError, type ConnectionConfig, type ConnectionField, type Endpoint } from "@tessera/core";

export type SslMode = "disable" | "require" | "verify-full";

/** The connection options this adapter understands (`ConnectionConfig.options`). */
export interface MysqlSettings {
  host: string;
  port: number;
  /** The database queries run in, and the one the tree opens first. Optional: MySQL works without one. */
  database?: string;
  user: string;
  /** As for Postgres: off for this computer, required elsewhere, unless set. */
  sslMode: SslMode;
  /** Sessions start with SET SESSION TRANSACTION READ ONLY, so the server refuses writes too. */
  readOnly: boolean;
  /** Connect here instead: the local end of an SSH tunnel to host:port. */
  via?: Endpoint;
}

export const connectionFields: ConnectionField[] = [
  { key: "host", kind: "text", label: "Host", placeholder: "localhost", required: true },
  { key: "port", kind: "number", label: "Port", placeholder: "3306", min: 1, max: 65535 },
  {
    key: "database",
    kind: "text",
    label: "Database",
    help: "Optional. Queries run in this database; the others are still listed.",
  },
  { key: "user", kind: "text", label: "User", placeholder: "root" },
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

export function parseSettings(config: ConnectionConfig): MysqlSettings {
  const o = config.options;
  const host = typeof o["host"] === "string" ? o["host"].trim() : "";
  if (!host) throw new TesseraError("invalid-input", "Enter the server's host name.");

  const port = o["port"] === undefined || o["port"] === "" ? 3306 : Number(o["port"]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TesseraError("invalid-input", "The port must be a number from 1 to 65535.");

  const database = typeof o["database"] === "string" && o["database"].trim() ? o["database"].trim() : undefined;
  const user = typeof o["user"] === "string" && o["user"].trim() ? o["user"].trim() : "root";

  const sslMode = o["sslMode"] ?? (LOCAL_HOSTS.has(host.toLowerCase()) ? "disable" : "require");
  if (!SSL_MODES.includes(sslMode as SslMode)) {
    throw new TesseraError("invalid-input", `SSL mode must be one of: ${SSL_MODES.join(", ")}.`);
  }
  return { host, port, ...(database ? { database } : {}), user, sslMode: sslMode as SslMode, readOnly: config.readOnly };
}

/**
 * mysql2 settings. Values come back JSON-compatible: dates and times as
 * text, DECIMAL as text, BIGINT as a number when it fits exactly (else text).
 */
export function connectionConfig(settings: MysqlSettings, secret: string | undefined): ConnectionOptions {
  const database = settings.database;
  return {
    host: settings.host,
    port: settings.port,
    // Through an SSH tunnel the socket goes to its local port, while host stays the server's own
    // name, which mysql2 checks TLS certificates against.
    ...(settings.via ? { stream: tunnelStream(settings.via) } : {}),
    user: settings.user,
    ...(secret === undefined ? {} : { password: secret }),
    ...(database ? { database } : {}),
    ...(settings.sslMode === "disable" ? {} : { ssl: { rejectUnauthorized: settings.sslMode === "verify-full" } }),
    // MySQL 8's default sign-in (caching_sha2_password) without TLS needs the server's RSA
    // key. Fetching it over a network could let someone swap it and recover the password,
    // so it's only allowed for this computer, where there is no network path.
    ...(settings.sslMode === "disable" && LOCAL_HOSTS.has(settings.host.toLowerCase()) ? { allowPublicKeyRetrieval: true } : {}),
    connectTimeout: 15_000,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: false,
    decimalNumbers: false,
    // FOUND_ROWS: UPDATE reports the rows it matched, not only those whose values changed,
    // so staged edits can tell "row is gone" from "value was already the same".
    // No LOCAL_FILES: a server must never be able to read files from this computer (LOAD DATA LOCAL).
    flags: ["+FOUND_ROWS", "-LOCAL_FILES"],
    connectAttributes: { program_name: "Tessera" },
  };
}

function tunnelStream({ host, port }: Endpoint): () => Socket {
  return () => {
    const socket = connect(port, host);
    socket.setNoDelay(true);
    return socket;
  };
}

export function describeServer(settings: MysqlSettings): string {
  return `${settings.host}:${settings.port}`;
}
