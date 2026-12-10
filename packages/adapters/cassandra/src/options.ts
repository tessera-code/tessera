import { TesseraError, type ConnectionConfig, type ConnectionField, type Endpoint } from "@tessera/core";

export type SslMode = "disable" | "require" | "verify-full";

export interface CassandraSettings {
  host: string;
  port: number;
  /** The data center the driver sends requests to; Cassandra's default is datacenter1. */
  dataCenter: string;
  /** The keyspace the query editor starts in, and the tree shows first. */
  keyspace?: string;
  user?: string;
  sslMode: SslMode;
  readOnly: boolean;
  name: string;
  /** Connect here instead: the local end of an SSH tunnel to host:port. */
  via?: Endpoint;
}

const SSL_MODES: readonly SslMode[] = ["disable", "require", "verify-full"];

export const connectionFields: ConnectionField[] = [
  { key: "host", kind: "text", label: "Host", placeholder: "localhost", help: "One node of the cluster; the driver finds the others." },
  { key: "port", kind: "number", label: "Port", placeholder: "9042", min: 1, max: 65535 },
  {
    key: "dataCenter",
    kind: "text",
    label: "Data center",
    placeholder: "datacenter1",
    help: "The data center to send requests to, as nodetool status names it.",
  },
  { key: "keyspace", kind: "text", label: "Keyspace", placeholder: "(none)", help: "Optional. The keyspace the query editor starts in." },
  { key: "user", kind: "text", label: "User", placeholder: "cassandra", help: "Leave empty for clusters without authentication." },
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

export function parseSettings(config: ConnectionConfig): CassandraSettings {
  const o = config.options;
  const host = text(o["host"]) ?? "localhost";
  const port = o["port"] === undefined ? 9042 : Number(o["port"]);
  const sslMode = (text(o["sslMode"]) ?? "disable") as SslMode;
  if (/[/@\s,]/.test(host)) throw new TesseraError("invalid-input", "Host should be one name or address only.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TesseraError("invalid-input", "Port must be a whole number from 1 to 65535.");
  if (!SSL_MODES.includes(sslMode)) throw new TesseraError("invalid-input", `Unknown TLS mode "${sslMode}".`);
  const settings: CassandraSettings = {
    host,
    port,
    dataCenter: text(o["dataCenter"]) ?? "datacenter1",
    sslMode,
    readOnly: config.readOnly,
    name: config.name,
  };
  const keyspace = text(o["keyspace"]);
  if (keyspace) settings.keyspace = keyspace;
  const user = text(o["user"]);
  if (user) settings.user = user;
  return settings;
}

/** "host:port", for messages. */
export function describeServer(s: Pick<CassandraSettings, "host" | "port">): string {
  return `${s.host.includes(":") ? `[${s.host}]` : s.host}:${s.port}`;
}
