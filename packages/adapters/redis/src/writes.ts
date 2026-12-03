import { TesseraError, type DataRecord, type KeyData, type ZScore } from "@tessera/core";
import { columnToField, isMeta, toStored } from "./values.js";

/** One Redis command: its name and arguments. */
export type Command = [string, ...string[]];

/** A command as redis-cli takes it, for previews: arguments with spaces or quotes are quoted. */
export function commandText([name, ...args]: Command): string {
  return [name, ...args.map(quoteArg)].join(" ");
}

export function quoteArg(arg: string): string {
  if (/^[\w:.\-+@/*{}|=,]+$/.test(arg)) return arg;
  // Control characters (code points below 0x20, and 0x7f) as escapes, so the preview stays on one line.
  // eslint-disable-next-line no-control-regex
  const escaped = arg.replace(/[\\"\x00-\x1f\x7f]/g, (c) =>
    c === "\\" ? "\\\\" : c === '"' ? '\\"' : c === "\n" ? "\\n" : c === "\r" ? "\\r" : c === "\t" ? "\\t" : `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`,
  );
  return `"${escaped}"`;
}

/** A TTL from the grid or the key editor: null (never expires) or whole seconds, at least 1. */
export function ttlValue(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new TesseraError("invalid-input", "A TTL is a whole number of seconds, 1 or more; leave it empty for no expiry. To remove a key now, delete it.");
  }
  return n;
}

export const ttlCommand = (name: string, ttl: number | null): Command => (ttl === null ? ["PERSIST", name] : ["EXPIRE", name, String(ttl)]);

/** What a grid row holds besides its key: either a string's value or hash fields, and maybe a TTL and type. */
export interface RowContent {
  type?: string;
  ttl?: number | null;
  value?: string;
  fields: Record<string, string>;
  /** Hash fields set to null, to remove. */
  removed: string[];
}

/** Splits a grid record (or a row's changes) into what Redis stores. `key` is handled by the caller. */
export function rowContent(record: DataRecord): RowContent {
  const out: RowContent = { fields: {}, removed: [] };
  for (const [column, value] of Object.entries(record)) {
    if (column === "key" || value === undefined) continue;
    if (column === "type") {
      if (value !== null) out.type = String(value);
    } else if (column === "ttl") out.ttl = ttlValue(value);
    else if (column === "value") {
      if (value === null) throw new TesseraError("invalid-input", 'A value can\'t be empty here. Use "" for empty text, or delete the key.');
      out.value = toStored(value, column);
    } else if (!isMeta(column)) {
      const field = columnToField(column);
      if (value === null) out.removed.push(field);
      else out.fields[field] = toStored(value, column);
    }
  }
  return out;
}

/** The commands that create `name` from a new grid row: a hash when it has fields, otherwise a string. */
export function insertCommands(name: string, record: DataRecord): Command[] {
  const row = rowContent(record);
  const fields = Object.entries(row.fields);
  const type = row.type ?? (fields.length > 0 ? "hash" : "string");
  const commands: Command[] = [];
  if (type === "hash") {
    if (row.value !== undefined) throw new TesseraError("invalid-input", "A hash has fields, not a value. Leave value empty.");
    if (fields.length === 0) throw new TesseraError("invalid-input", "A new hash needs at least one field.");
    commands.push(["HSET", name, ...fields.flat()]);
  } else if (type === "string") {
    if (fields.length > 0) throw new TesseraError("invalid-input", `A string has a value, not fields like "${fields[0]![0]}". Set type to hash, or use the value column.`);
    if (row.value === undefined) throw new TesseraError("invalid-input", "A new string key needs a value.");
    commands.push(["SET", name, row.value]);
  } else {
    throw new TesseraError("invalid-input", `Add ${type} keys with "+ Key", which edits every type.`);
  }
  if (row.ttl != null) commands.push(ttlCommand(name, row.ttl));
  return commands;
}

/**
 * The commands that apply a grid row's changes to the key `name` of type
 * `type`. A new key name renames it first.
 */
export function updateCommands(name: string, type: string, changes: DataRecord, newName?: string): Command[] {
  const row = rowContent(changes);
  const commands: Command[] = [];
  const target = newName ?? name;
  if (newName !== undefined && newName !== name) commands.push(["RENAME", name, newName]);
  if (row.type !== undefined && row.type !== type) throw new TesseraError("invalid-input", "A key's type can't be changed in the grid. Open the key to rewrite it.");
  if (row.value !== undefined) {
    if (type !== "string") throw new TesseraError("invalid-input", `This key is a ${type}. Open it to edit its value.`);
    commands.push(["SET", target, row.value, "KEEPTTL"]);
  }
  const fields = Object.entries(row.fields);
  if (fields.length > 0 || row.removed.length > 0) {
    if (type !== "hash") throw new TesseraError("invalid-input", `This key is a ${type}, so it has no fields. Use the value column, or open the key.`);
    if (row.removed.length > 0) commands.push(["HDEL", target, ...row.removed]);
    if (fields.length > 0) commands.push(["HSET", target, ...fields.flat()]);
  }
  if (row.ttl !== undefined) commands.push(ttlCommand(target, row.ttl));
  return commands;
}

// --- the key editor ---

const zscore = (s: ZScore): string => (s === "inf" ? "+inf" : s === "-inf" ? "-inf" : String(s));

/** The commands that write `data` to a key that doesn't exist (any more). */
export function createCommands(name: string, data: KeyData): Command[] {
  switch (data.type) {
    case "string":
      return [["SET", name, data.value]];
    case "hash":
      return [["HSET", name, ...Object.entries(data.value).flat()]];
    case "list":
      return [["RPUSH", name, ...data.value]];
    case "set":
      return [["SADD", name, ...data.value]];
    case "zset":
      return [["ZADD", name, ...Object.entries(data.value).flatMap(([m, s]) => [zscore(s), m])]];
    case "stream":
      return data.value.map((e) => ["XADD", name, e.id, ...Object.entries(e.fields).flat()] as Command);
  }
}

/**
 * The commands that turn the key's `current` value into `next` (same type):
 * only what changed for hashes, sets, sorted sets and streams, so field
 * expiries and consumer groups stay; strings are set and lists rewritten.
 */
export function diffCommands(name: string, current: KeyData, next: KeyData): Command[] {
  if (current.type !== next.type) throw new Error("diffCommands needs values of one type");
  switch (next.type) {
    case "string":
      return (current.value as string) === next.value ? [] : [["SET", name, next.value, "KEEPTTL"]];
    case "list": {
      const cur = current.value as string[];
      if (cur.length === next.value.length && cur.every((v, i) => v === next.value[i])) return [];
      return [["DEL", name], ["RPUSH", name, ...next.value]];
    }
    case "hash": {
      const cur = current.value as Record<string, string>;
      const removed = Object.keys(cur).filter((f) => !(f in next.value));
      const changed = Object.entries(next.value).filter(([f, v]) => cur[f] !== v);
      const out: Command[] = [];
      if (changed.length) out.push(["HSET", name, ...changed.flat()]);
      if (removed.length) out.push(["HDEL", name, ...removed]);
      return out;
    }
    case "set": {
      const cur = new Set(current.value as string[]);
      const want = new Set(next.value);
      const added = next.value.filter((m) => !cur.has(m));
      const removed = [...cur].filter((m) => !want.has(m));
      const out: Command[] = [];
      if (added.length) out.push(["SADD", name, ...added]);
      if (removed.length) out.push(["SREM", name, ...removed]);
      return out;
    }
    case "zset": {
      const cur = current.value as Record<string, ZScore>;
      const changed = Object.entries(next.value).filter(([m, s]) => cur[m] !== s);
      const removed = Object.keys(cur).filter((m) => !(m in next.value));
      const out: Command[] = [];
      if (changed.length) out.push(["ZADD", name, ...changed.flatMap(([m, s]) => [zscore(s), m])]);
      if (removed.length) out.push(["ZREM", name, ...removed]);
      return out;
    }
    case "stream": {
      const cur = new Map((current.value as { id: string; fields: Record<string, string> }[]).map((e) => [e.id, e.fields]));
      const kept = new Set<string>();
      const out: Command[] = [];
      for (const entry of next.value) {
        if (entry.id === "*") {
          out.push(["XADD", name, "*", ...Object.entries(entry.fields).flat()]);
          continue;
        }
        const was = cur.get(entry.id);
        if (!was) throw new TesseraError("invalid-input", `Entry ${entry.id} isn't in the stream. Give new entries the ID "*".`);
        if (JSON.stringify(Object.entries(was)) !== JSON.stringify(Object.entries(entry.fields))) {
          throw new TesseraError("invalid-input", `Stream entries can't be changed, only added or removed (entry ${entry.id}).`);
        }
        kept.add(entry.id);
      }
      const removed = [...cur.keys()].filter((id) => !kept.has(id));
      // Removals first, so a new entry's ID is still made after the last one.
      return removed.length ? [["XDEL", name, ...removed], ...out] : out;
    }
  }
}
