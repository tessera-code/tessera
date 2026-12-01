/** Every database engine Tessera knows about. An adapter package exists (or is planned) for each. */
export type EngineId =
  | "postgres"
  | "mysql"
  | "sqlite"
  | "mssql"
  | "oracle"
  | "mongodb"
  | "redis"
  | "cassandra"
  | "dynamodb";

export interface SshTunnelConfig {
  host: string;
  port: number;
  username: string;
  /** Keychain reference for a password or private-key passphrase; never the secret itself. */
  secretRef?: string;
  privateKeyPath?: string;
}

/**
 * A saved connection as it is stored on disk. Secrets are never stored here:
 * `secretRef` points at the OS keychain entry that holds the password.
 */
export interface ConnectionConfig {
  id: string;
  name: string;
  engine: EngineId;
  /** Engine-specific fields: host/port/database, a file path for SQLite, a URI for MongoDB, … */
  options: Record<string, string | number | boolean>;
  secretRef?: string;
  ssh?: SshTunnelConfig;
  /** When true, the app refuses every write through this connection. */
  readOnly: boolean;
  /** Optional colour tag so production connections stand out. */
  color?: string;
}
