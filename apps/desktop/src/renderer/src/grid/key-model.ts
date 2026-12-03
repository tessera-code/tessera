import { keyDataProblem, type KeyData, type KeyType, type ObjectRef } from "@tessera/core";
import { jsonError } from "./document-model";

/**
 * The key editor's rules, kept free of React and Monaco so they can be
 * tested. A string is edited as plain text; every other type as JSON:
 * hash { "field": "value" }, list and set ["a", "b"], sorted set
 * { "member": score }, stream [{ "id": "…", "fields": { … } }].
 */

export const TYPE_LABELS: Record<KeyType, string> = {
  string: "String",
  hash: "Hash",
  list: "List",
  set: "Set",
  zset: "Sorted set",
  stream: "Stream",
};

/** The editor's text for a value. */
export function keyText(data: KeyData): string {
  return data.type === "string" ? data.value : JSON.stringify(data.value, null, 2);
}

/** Starting text for a new key of `type`. */
export function newKeyText(type: KeyType): string {
  switch (type) {
    case "string":
      return "";
    case "hash":
      return '{\n  "field": "value"\n}';
    case "list":
      return '[\n  "first item"\n]';
    case "set":
      return '[\n  "member"\n]';
    case "zset":
      return '{\n  "member": 1\n}';
    case "stream":
      return '[\n  { "id": "*", "fields": { "field": "value" } }\n]';
  }
}

export type ParsedKey = { ok: true; data: KeyData } | { ok: false; message: string; line?: number; column?: number };

/** The editor's text as a value of `type`, or what's wrong with it (with where, for JSON mistakes). */
export function parseKeyText(type: KeyType, text: string, isNew: boolean): ParsedKey {
  let data: KeyData;
  if (type === "string") data = { type, value: text };
  else {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      const { at, expected } = jsonError(text);
      const before = text.slice(0, at);
      const line = before.split("\n").length;
      const column = at - before.lastIndexOf("\n");
      const found = at >= text.length ? "the end" : JSON.stringify(text[at]);
      return { ok: false, message: `Expected ${expected} but found ${found} (line ${line}, column ${column}).`, line, column };
    }
    data = { type, value } as KeyData;
  }
  const problem = keyDataProblem(data, isNew);
  return problem ? { ok: false, message: problem } : { ok: true, data };
}

export type ParsedTtl = { ok: true; ttl: number | null } | { ok: false; message: string };

/** The TTL field: empty for no expiry, else whole seconds. */
export function parseTtl(text: string): ParsedTtl {
  const t = text.trim();
  if (!t) return { ok: true, ttl: null };
  const n = Number(t);
  return Number.isSafeInteger(n) && n >= 1 ? { ok: true, ttl: n } : { ok: false, message: "TTL is a whole number of seconds, 1 or more. Leave it empty for no expiry." };
}

/** The fixed start of a key group's names ("user:" for "user:*"), to start a new key's name with. */
export function groupPrefix(target: ObjectRef): string {
  const pattern = target.path[target.path.length - 1] ?? "";
  return pattern.endsWith("*") ? pattern.slice(0, -1) : "";
}

/** "3 items", "1 field", "12 characters", … */
export function describeLength(type: string, length: number): string {
  const unit = type === "string" ? "byte" : type === "hash" ? "field" : type === "zset" || type === "set" ? "member" : type === "stream" ? "entry" : "item";
  const plural = length === 1 ? unit : unit === "entry" ? "entries" : `${unit}s`;
  return `${length.toLocaleString()} ${plural}`;
}
