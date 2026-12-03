/**
 * Whole keys of a key-value store (Redis and compatible servers), as the key
 * editor reads and writes them. Values are text; data that isn't valid UTF-8
 * is shown but can't be edited.
 */

/** A sorted set member's score: a number, or "inf" / "-inf". */
export type ZScore = number | "inf" | "-inf";

/** One stream entry. `id` is "*" for an entry to add with a server-made ID. */
export interface StreamEntry {
  id: string;
  fields: Record<string, string>;
}

export type KeyData =
  | { type: "string"; value: string }
  | { type: "hash"; value: Record<string, string> }
  | { type: "list"; value: string[] }
  | { type: "set"; value: string[] }
  /** Members by score order. */
  | { type: "zset"; value: Record<string, ZScore> }
  | { type: "stream"; value: StreamEntry[] };

export type KeyType = KeyData["type"];

export const KEY_TYPES: readonly KeyType[] = ["string", "hash", "list", "set", "zset", "stream"];

/** A key as `getKey` returns it. */
export interface KeyEntry {
  /** The key's full name. */
  name: string;
  /** Seconds until the key expires, or null when it doesn't. */
  ttl: number | null;
  /**
   * The value, or as much of it as was loaded. Other types (e.g. modules'
   * JSON or time series) have no editable value and come back as null.
   */
  data: KeyData | null;
  /** The engine's own type name, e.g. "hash" or "ReJSON-RL". */
  typeName: string;
  /** Items in the whole value (characters for a string). */
  length: number;
  /** Set when the key can be viewed but not saved here, saying why (too large, not text, …). */
  readOnly?: string;
}

/** What the key editor saves. */
export interface KeyInput {
  name: string;
  /** Seconds until it expires, null for never; leave it out to keep the current expiry. */
  ttl?: number | null;
  data: KeyData;
}

/**
 * Why `data` can't be saved, or undefined when it can. Collections need at
 * least one item: Redis removes empty ones (a stream may stay empty once it exists).
 */
export function keyDataProblem(data: KeyData, isNew: boolean): string | undefined {
  const isText = (v: unknown) => typeof v === "string";
  switch (data.type) {
    case "string":
      return isText(data.value) ? undefined : "A string's value must be text.";
    case "hash": {
      if (!isPlainObject(data.value)) return 'A hash is written as an object: { "field": "value" }.';
      const entries = Object.entries(data.value);
      if (entries.length === 0) return "A hash needs at least one field. To remove the key, delete it.";
      const bad = entries.find(([, v]) => !isText(v));
      return bad ? `The value of "${bad[0]}" must be text (in quotes).` : undefined;
    }
    case "list":
    case "set": {
      const name = data.type === "list" ? "A list" : "A set";
      if (!Array.isArray(data.value)) return `${name} is written as an array: ["a", "b"].`;
      if (data.value.length === 0) return `${name} needs at least one item. To remove the key, delete it.`;
      if (!data.value.every(isText)) return `Every item of ${name.toLowerCase()} must be text (in quotes).`;
      if (data.type === "set" && new Set(data.value).size !== data.value.length) return "A set can't hold the same member twice.";
      return undefined;
    }
    case "zset": {
      if (!isPlainObject(data.value)) return 'A sorted set is written as an object of scores: { "member": 1.5 }.';
      const entries = Object.entries(data.value);
      if (entries.length === 0) return "A sorted set needs at least one member. To remove the key, delete it.";
      const bad = entries.find(([, s]) => !(typeof s === "number" && Number.isFinite(s)) && s !== "inf" && s !== "-inf");
      return bad ? `The score of "${bad[0]}" must be a number, "inf" or "-inf".` : undefined;
    }
    case "stream": {
      if (!Array.isArray(data.value)) return 'A stream is written as an array of entries: [{ "id": "*", "fields": { "f": "v" } }].';
      if (isNew && data.value.length === 0) return "A new stream needs at least one entry.";
      for (const [i, e] of data.value.entries()) {
        if (!isPlainObject(e) || typeof e.id !== "string" || !isPlainObject(e.fields)) return `Entry ${i + 1} needs an "id" (or "*") and "fields".`;
        if (!/^(\*|\d+(-(\d+|\*))?)$/.test(e.id)) return `Entry ${i + 1} has an ID that isn't valid: "${e.id}". Use "*" for a new entry.`;
        const fields = Object.entries(e.fields);
        if (fields.length === 0) return `Entry ${i + 1} needs at least one field.`;
        if (!fields.every(([, v]) => isText(v))) return `Every field value of entry ${i + 1} must be text (in quotes).`;
      }
      return undefined;
    }
    default:
      return "Unknown key type.";
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
