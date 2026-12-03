import { randomUUID } from "node:crypto";
import { z } from "zod";
import { TesseraError, type ConnectionConfig } from "@tessera/core";
import type { ConnectionList, ConnectionSummary } from "../../shared/ipc";
import type { SecretStore } from "../storage/secret-store";
import type { SettingsStore } from "../storage/settings-store";
import { colorSchema, connectionNameSchema, connectionOptionsSchema, engineSchema, sshSettingsSchema, type StoredConnection } from "../storage/schema";
import { InvalidInputError, parse } from "../validation";

export const passwordSchema = z.string().max(10_000);

const connectionInputSchema = z.strictObject({
  name: connectionNameSchema,
  engine: engineSchema,
  options: connectionOptionsSchema,
  readOnly: z.boolean(),
  color: colorSchema.optional(),
  password: passwordSchema.optional(),
  ssh: sshSettingsSchema.optional(),
  sshPassword: passwordSchema.optional(),
});

const connectionPatchSchema = z.strictObject({
  name: connectionNameSchema.optional(),
  engine: engineSchema.optional(),
  options: connectionOptionsSchema.optional(),
  readOnly: z.boolean().optional(),
  color: colorSchema.nullable().optional(),
  password: passwordSchema.nullable().optional(),
  ssh: sshSettingsSchema.nullable().optional(),
  sshPassword: passwordSchema.nullable().optional(),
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
const sshSecretRefFor = (id: string): string => `connection:${id}:ssh`;

/** The keychain entries a connection refers to. */
const secretRefsOf = (c: StoredConnection): string[] => [c.secretRef, c.ssh?.secretRef].filter((r): r is string => r !== undefined);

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
    const refs = this.settings.get().connections.flatMap(secretRefsOf);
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
    const { password, ssh, sshPassword, ...fields } = parse(connectionInputSchema, input);
    this.settings.assertWritable();
    const id = randomUUID();
    const connection: StoredConnection = { id, ...fields, ...(ssh ? { ssh: { ...ssh } } : {}) };

    try {
      if (password !== undefined) {
        connection.secretRef = secretRefFor(id);
        await this.secrets.set(connection.secretRef, password);
      }
      if (connection.ssh && sshPassword !== undefined) {
        connection.ssh.secretRef = sshSecretRefFor(id);
        await this.secrets.set(connection.ssh.secretRef, sshPassword);
      }
      await this.settings.update((s) => {
        s.connections.push(connection);
      });
    } catch (err) {
      for (const ref of secretRefsOf(connection)) await this.secrets.delete(ref).catch(() => undefined);
      throw err;
    }
    return this.summarize(connection);
  }

  async update(id: unknown, patch: unknown): Promise<ConnectionSummary> {
    const connectionId = parse(idSchema, id);
    const { password, color, ssh, sshPassword, ...fields } = parse(connectionPatchSchema, patch);
    const existing = this.find(connectionId);
    this.settings.assertWritable();

    // Passwords first: if they can't be stored, the rest of the change isn't applied either.
    const ref = secretRefFor(connectionId);
    if (typeof password === "string") await this.secrets.set(ref, password);
    const sshRef = sshSecretRefFor(connectionId);
    const hasSsh = ssh === undefined ? existing.ssh !== undefined : ssh !== null;
    const setSshPassword = typeof sshPassword === "string" && hasSsh;
    if (setSshPassword) await this.secrets.set(sshRef, sshPassword);

    const next = await this.settings.update((s) => {
      const c = s.connections.find((x) => x.id === connectionId);
      if (!c) throw new ConnectionNotFoundError();
      Object.assign(c, fields);
      if (color === null) delete c.color;
      else if (color !== undefined) c.color = color;
      if (typeof password === "string") c.secretRef = ref;
      else if (password === null) delete c.secretRef;
      if (ssh === null) delete c.ssh;
      else if (ssh !== undefined) c.ssh = { ...ssh, ...(c.ssh?.secretRef ? { secretRef: c.ssh.secretRef } : {}) };
      if (c.ssh && setSshPassword) c.ssh.secretRef = sshRef;
      else if (c.ssh && sshPassword === null) delete c.ssh.secretRef;
    });
    if (password === null && existing.secretRef) await this.secrets.delete(existing.secretRef);
    if ((ssh === null || sshPassword === null) && existing.ssh?.secretRef) await this.secrets.delete(existing.ssh.secretRef);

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
    if (copy.ssh) delete copy.ssh.secretRef;
    try {
      const secret = secretRef ? await this.secrets.get(secretRef) : undefined;
      if (secret !== undefined) {
        copy.secretRef = secretRefFor(copy.id);
        await this.secrets.set(copy.secretRef, secret);
      }
      const sshSecret = original.ssh?.secretRef ? await this.secrets.get(original.ssh.secretRef) : undefined;
      if (copy.ssh && sshSecret !== undefined) {
        copy.ssh.secretRef = sshSecretRefFor(copy.id);
        await this.secrets.set(copy.ssh.secretRef, sshSecret);
      }
      await this.settings.update((s) => {
        const at = s.connections.findIndex((c) => c.id === original.id);
        s.connections.splice(at + 1, 0, copy);
      });
    } catch (err) {
      for (const ref of secretRefsOf(copy)) await this.secrets.delete(ref).catch(() => undefined);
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
    for (const ref of secretRefsOf(existing)) await this.secrets.delete(ref);
  }

  /** For the main process only (connecting, #4). Never send the result to the renderer. */
  async getConnectionWithSecret(id: string): Promise<{ config: ConnectionConfig; secret?: string; sshSecret?: string }> {
    const config = this.find(id);
    const secret = config.secretRef ? await this.secrets.get(config.secretRef) : undefined;
    const sshSecret = config.ssh?.secretRef ? await this.secrets.get(config.ssh.secretRef) : undefined;
    return { config, ...(secret === undefined ? {} : { secret }), ...(sshSecret === undefined ? {} : { sshSecret }) };
  }

  private find(id: string): StoredConnection {
    const found = this.settings.get().connections.find((c) => c.id === id);
    if (!found) throw new ConnectionNotFoundError();
    return found;
  }

  private summarize(c: StoredConnection): ConnectionSummary {
    const { secretRef, ssh, ...rest } = c;
    const { secretRef: sshRef, ...sshSettings } = ssh ?? {};
    return {
      ...rest,
      hasPassword: secretRef !== undefined && this.secrets.has(secretRef),
      ...(ssh ? { ssh: sshSettings as typeof ssh } : {}),
      hasSshPassword: sshRef !== undefined && this.secrets.has(sshRef),
    };
  }
}
