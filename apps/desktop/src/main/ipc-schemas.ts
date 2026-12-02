import { z } from "zod";
import type { ChangeSet, ObjectRef, ReadOptions } from "@tessera/core";
import { connectionIdSchema, passwordSchema } from "./connections/connection-service";
import { connectionOptionsSchema, engineSchema } from "./storage/schema";

// Limits keep a buggy or compromised renderer from sending absurd payloads.
const name = z.string().max(1000);

export { connectionIdSchema };
export const requestIdSchema = z.uuid();
export const optionalRequestIdSchema = requestIdSchema.optional();

export const objectRefSchema = z.strictObject({
  path: z.array(name).min(1).max(10),
  kind: z.enum(["database", "schema", "table", "view", "collection", "keyspace", "keyPattern"]),
}) satisfies z.ZodType<ObjectRef>;

export const readOptionsSchema = z.strictObject({
  filters: z
    .array(
      z.strictObject({
        field: name,
        op: z.enum(["eq", "neq", "lt", "lte", "gt", "gte", "contains", "isNull", "notNull"]),
        value: z.unknown().optional(),
      }),
    )
    .max(50)
    .optional(),
  sort: z.array(z.strictObject({ field: name, direction: z.enum(["asc", "desc"]) })).max(20).optional(),
  limit: z.int().min(1).max(10_000),
  cursor: z.string().max(10_000).optional(),
}) satisfies z.ZodType<ReadOptions>;

const recordSchema = z.record(name, z.unknown());
export const dataRecordSchema = recordSchema;
export const recordKeySchema = recordSchema.refine((key) => Object.keys(key).length > 0, "A record key can't be empty.");
export const recordsSchema = z.array(recordSchema).min(1).max(10_000);
export const recordKeysSchema = z.array(recordKeySchema).min(1).max(10_000);

export const changeSetSchema = z
  .strictObject({
    deletes: z.array(recordKeySchema).max(10_000).optional(),
    updates: z.array(z.strictObject({ key: recordKeySchema, changes: recordSchema })).max(10_000).optional(),
    inserts: z.array(recordSchema).max(10_000).optional(),
  })
  .refine((c) => (c.deletes?.length ?? 0) + (c.updates?.length ?? 0) + (c.inserts?.length ?? 0) > 0, "There are no changes to apply.") satisfies z.ZodType<ChangeSet>;

export const runQueryOptionsSchema = z.strictObject({ confirmed: z.boolean().optional() }).optional();

export const queryTextSchema = z.string().min(1, "The query is empty.").max(1_000_000);

export const connectionTestInputSchema = z.strictObject({
  connectionId: connectionIdSchema.optional(),
  engine: engineSchema,
  options: connectionOptionsSchema,
  password: passwordSchema.optional(),
});

export const filePickerOptionsSchema = z.strictObject({
  title: z.string().max(200).optional(),
  filters: z
    .array(z.strictObject({ name: z.string().max(100), extensions: z.array(z.string().regex(/^(?:\*|[\w-]{1,20})$/)).min(1).max(20) }))
    .max(10)
    .optional(),
  // A bare file name: the folder is always the user's choice in the dialog.
  defaultName: z
    .string()
    .max(200)
    .regex(/^[^/\\]+$/)
    .optional(),
});
