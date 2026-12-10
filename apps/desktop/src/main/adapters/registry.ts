import { join } from "node:path";
import { TesseraError, type AdapterFactory, type EngineId } from "@tessera/core";
import cassandraAdapter from "@tessera/adapter-cassandra";
import dynamoAdapter from "@tessera/adapter-dynamodb";
import memoryAdapter from "@tessera/adapter-memory";
import mongoAdapter from "@tessera/adapter-mongodb";
import mssqlAdapter from "@tessera/adapter-mssql";
import mysqlAdapter from "@tessera/adapter-mysql";
import oracleAdapter from "@tessera/adapter-oracle";
import postgresAdapter from "@tessera/adapter-postgres";
import redisAdapter from "@tessera/adapter-redis";
import { sqliteAdapterFactory } from "@tessera/adapter-sqlite";
import type { EngineInfo } from "../../shared/ipc";

/** The engines this build can connect to. */
export class AdapterRegistry {
  private readonly factories = new Map<EngineId, AdapterFactory>();

  register(factory: AdapterFactory): this {
    if (this.factories.has(factory.engine)) throw new Error(`Adapter for "${factory.engine}" registered twice.`);
    this.factories.set(factory.engine, factory);
    return this;
  }

  get(engine: EngineId): AdapterFactory {
    const factory = this.factories.get(engine);
    if (!factory) throw new TesseraError("unsupported", `This version of Tessera can't connect to ${engine} databases yet.`);
    return factory;
  }

  list(): EngineInfo[] {
    return [...this.factories.values()].map(({ engine, displayName, capabilities, connectionFields, usesPassword, tunnelTarget }) => ({
      engine,
      displayName,
      capabilities,
      connectionFields,
      usesPassword,
      supportsSsh: tunnelTarget !== undefined,
    }));
  }
}

/**
 * The registry the app uses. Each new adapter package is added here.
 * `dev` adds the in-memory fake, which never ships in release builds.
 */
export function createRegistry({ dev }: { dev: boolean }): AdapterRegistry {
  const registry = new AdapterRegistry()
    .register(postgresAdapter)
    .register(mysqlAdapter)
    // The SQLite host is built next to the main process code (see electron.vite.config.ts).
    .register(sqliteAdapterFactory(join(__dirname, "sqlite-host.js")))
    .register(mongoAdapter)
    .register(mssqlAdapter)
    .register(oracleAdapter)
    .register(redisAdapter)
    .register(cassandraAdapter)
    .register(dynamoAdapter);
  if (dev) registry.register(memoryAdapter);
  return registry;
}
