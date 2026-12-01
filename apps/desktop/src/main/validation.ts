import { z } from "zod";
import { TesseraError } from "@tessera/core";

/** Input from the renderer failed validation. The message is meant for the user. */
export class InvalidInputError extends TesseraError {
  constructor(error: z.ZodError) {
    super("invalid-input", z.prettifyError(error));
    this.name = "InvalidInputError";
  }
}

/** Validates a value from the renderer, throwing `InvalidInputError` if it doesn't match. */
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new InvalidInputError(result.error);
  return result.data;
}
