import { z } from "zod";
import { ENGINE_IDS, type ConnectionConfig } from "@tessera/core";

/**
 * The settings file format. Bump this and add a step to `migrations.ts`
 * whenever the stored shape changes, so older files keep loading.
 */
export const CURRENT_SCHEMA_VERSION = 1;

export const connectionNameSchema = z.string().trim().min(1, "Name is required").max(200);
export const engineSchema = z.enum(ENGINE_IDS);
export const connectionOptionsSchema = z
  .record(z.string().min(1).max(100), z.union([z.string().max(4096), z.number().finite(), z.boolean()]))
  .refine((options) => Object.keys(options).length <= 50, "Too many connection options");
export const colorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Colour must look like #1a2b3c");

/** An SSH tunnel's settings. Its password or key passphrase is in the keychain, under `secretRef`. */
export const sshSettingsSchema = z.object({
  host: z.string().trim().min(1, "Enter the SSH server's host name").max(255),
  port: z.int().min(1).max(65535),
  username: z.string().trim().min(1, "Enter the SSH user name").max(200),
  privateKeyPath: z.string().trim().min(1).max(4096).optional(),
});

const storedConnectionSchema = z.object({
  id: z.uuid(),
  name: connectionNameSchema,
  engine: engineSchema,
  options: connectionOptionsSchema,
  secretRef: z.string().optional(),
  ssh: sshSettingsSchema.extend({ secretRef: z.string().optional() }).optional(),
  readOnly: z.boolean(),
  color: colorSchema.optional(),
});

export const settingsSchema = z.object({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION),
  connections: z.array(storedConnectionSchema),
  // Filled in by later features (theme, update channel, ...). Unknown keys are kept.
  preferences: z.looseObject({}),
});

export type Settings = z.infer<typeof settingsSchema>;
export type StoredConnection = Settings["connections"][number];

// Compile-time check that what we store is a valid ConnectionConfig.
const _storedIsConfig = (c: StoredConnection): ConnectionConfig => c;
void _storedIsConfig;

export function emptySettings(): Settings {
  return { schemaVersion: CURRENT_SCHEMA_VERSION, connections: [], preferences: {} };
}
