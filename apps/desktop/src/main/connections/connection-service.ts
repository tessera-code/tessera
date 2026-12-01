import { randomUUID } from "node:crypto";
import { z } from "zod";
import { TesseraError, type ConnectionConfig } from "@tessera/core";
import type { ConnectionList, ConnectionSummary } from "../../shared/ipc";
import type { SecretStore } from "../storage/secret-store";
import type { SettingsStore } from "../storage/settings-store";
import { colorSchema, connectionNameSchema, connectionOptionsSchema, engineSchema, type StoredConnection } from "../storage/schema";
import { InvalidInputError, parse } from "../validation";

export const passwordSchema = z.string().max(10_000);

const connectionInputSchema = z.strictObject({
  name: connectionNameSchema,
  engine: engineSchema,
  options: connectionOptionsSchema,
  readOnly: z.boolean(),
  color: colorSchema.optional(),
  password: passwordSchema.optional(),
});

const connectionPatchSchema = z.strictObject({
  name: connectionNameSchema.optional(),
  engine: engineSchema.optional(),
  options: connectionOptionsSchema.optional(),
  readOnly: z.boolean().optional(),
  color: colorSchema.nullable().optional(),
  password: passwordSchema.nullable().optional(),
});

export const connectionIdSchema = z.uuid();
const idSchema = connectionIdSchema;

export { InvalidInputError };

export class ConnectionNotFoundError extends TesseraError {
  constructor() {
    super("not-found", "That connection no longer exists.");
    this.name = "ConnectionNotFoundError";
  }
}

const secretRefFor = (id: string): string => `connection:${id}`;

/** Patch fields that don't affect how Tessera connects, so an open session can stay open. */
const COSMETIC_FIELDS = new Set(["name", "color"]);

/** Whether applying `patch` changes how the connection connects (so an open session must close). */
export function changesConnection(patch: unknown): boolean {
  if (typeof patch !== "object" || patch === null) return true;
  return Object.keys(patch).some((key) => !COSMETIC_FIELDS.has(key));
}

/** "Prod" -> "Prod (copy)", then "Prod (copy 2)", ... skipping names already taken. */
export function copyName(name: string, taken: Iterable<string>): string {
  const names = new Set(taken);
  const base = name.replace(/ \(copy(?: \d+)?\)$/, "");
  for (let n = 1; ; n++) {
    const candidate = `${base} (copy${n === 1 ? "" : ` ${n}`})`.slice(-200);
    if (!names.has(candidate)) return candidate;
  }
}

/**
 * Saved connections: the only place that changes them. Arguments are typed
 * `unknown` because they arrive from the renderer and are validated here.
 */
export class ConnectionService {
  constructor(
    private readonly settings: SettingsStore,
    private readonly secrets: SecretStore,
  ) {}

  /** Drops stored passwords that no connection refers to. Call once at startup. */
  async pruneSecrets(): Promise<void> {
    if (this.settings.warning) return; // settings didn't load fully; don't guess what's unused
    const refs = this.settings.get().connections.flatMap((c) => (c.secretRef ? [c.secretRef] : []));
    await this.secrets.prune(new Set(refs));
  }

  list(): ConnectionList {
    const warning = [this.settings.warning, this.secrets.warning].filter(Boolean).join(" ");
    return {
      connections: this.settings.get().connections.map((c) => this.summarize(c)),
      canSavePasswords: this.secrets.available,
      ...(warning ? { warning } : {}),
    };
  }

  async create(input: unknown): Promise<ConnectionSummary> {
    const { password, ...fields } = parse(connectionInputSchema, input);
    this.settings.assertWritable();
    const id = randomUUID();
    const connection: StoredConnection = { id, ...fields };

    if (password !== undefined) {
      connection.secretRef = secretRefFor(id);
      await this.secrets.set(connection.secretRef, password);
    }
    try {
      await this.settings.update((s) => {
        s.connections.push(connection);
      });
    } catch (err) {
      if (connection.secretRef) await this.secrets.delete(connection.secretRef).catch(() => undefined);
      throw err;
    }
    return this.summarize(connection);
  }

  async update(id: unknown, patch: unknown): Promise<ConnectionSummary> {
    const connectionId = parse(idSchema, id);
    const { password, color, ...fields } = parse(connectionPatchSchema, patch);
    const existing = this.find(connectionId);
    this.settings.assertWritable();

    // Password first: if it can't be stored, the rest of the change isn't applied either.
    const ref = secretRefFor(connectionId);
    if (typeof password === "string") await this.secrets.set(ref, password);

    const next = await this.settings.update((s) => {
      const c = s.connections.find((x) => x.id === connectionId);
      if (!c) throw new ConnectionNotFoundError();
      Object.assign(c, fields);
      if (color === null) delete c.color;
      else if (color !== undefined) c.color = color;
      if (typeof password === "string") c.secretRef = ref;
      else if (password === null) delete c.secretRef;
    });
    if (password === null && existing.secretRef) await this.secrets.delete(existing.secretRef);

    return this.summarize(next.connections.find((c) => c.id === connectionId)!);
  }

  async duplicate(id: unknown): Promise<ConnectionSummary> {
    const original = this.find(parse(idSchema, id));
    this.settings.assertWritable();
    const { id: _id, secretRef, ...fields } = original;
    const copy: StoredConnection = {
      ...structuredClone(fields),
      id: randomUUID(),
      name: copyName(original.name, this.settings.get().connections.map((c) => c.name)),
    };
    const secret = secretRef ? await this.secrets.get(secretRef) : undefined;
    if (secret !== undefined) {
      copy.secretRef = secretRefFor(copy.id);
      await this.secrets.set(copy.secretRef, secret);
    }
    try {
      await this.settings.update((s) => {
        const at = s.connections.findIndex((c) => c.id === original.id);
        s.connections.splice(at + 1, 0, copy);
      });
    } catch (err) {
      if (copy.secretRef) await this.secrets.delete(copy.secretRef).catch(() => undefined);
      throw err;
    }
    return this.summarize(copy);
  }

  async delete(id: unknown): Promise<void> {
    const connectionId = parse(idSchema, id);
    const existing = this.find(connectionId);
    await this.settings.update((s) => {
      s.connections = s.connections.filter((c) => c.id !== connectionId);
    });
    if (existing.secretRef) await this.secrets.delete(existing.secretRef);
  }

  /** For the main process only (connecting, #4). Never send the result to the renderer. */
  async getConnectionWithSecret(id: string): Promise<{ config: ConnectionConfig; secret?: string }> {
    const config = this.find(id);
    const secret = config.secretRef ? await this.secrets.get(config.secretRef) : undefined;
    return secret === undefined ? { config } : { config, secret };
  }

  private find(id: string): StoredConnection {
    const found = this.settings.get().connections.find((c) => c.id === id);
    if (!found) throw new ConnectionNotFoundError();
    return found;
  }

  private summarize(c: StoredConnection): ConnectionSummary {
    const { secretRef, ...rest } = c;
    return { ...rest, hasPassword: secretRef !== undefined && this.secrets.has(secretRef) };
  }
}
