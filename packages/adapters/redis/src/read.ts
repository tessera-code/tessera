import { throwIfCancelled, type DataRecord, type KeyData, type KeyEntry, type StreamEntry, type ZScore } from "@tessera/core";
import { decode, fieldToColumn, gridValue, rowKey } from "./values.js";

/** Sends commands in one round trip and returns their replies (Buffers for strings; integers as text). */
export interface Reader {
  batch(commands: [string, ...string[]][]): Promise<unknown[]>;
}

/** A hash with more fields than this shows them in `value` instead of as columns. */
export const HASH_COLUMNS_MAX = 100;
/** Items of a list, set or sorted set shown in the grid's `value`; stream entries shown. */
export const PREVIEW_ITEMS = 100;
export const PREVIEW_ENTRIES = 20;
/** Bytes of a string shown in the grid. Longer strings are cut, and can't be edited there. */
export const CELL_BYTES = 64 * 1024;
/** The most items, and string bytes, the key editor loads to edit; larger keys open read-only. */
export const EDIT_ITEMS = 10_000;
export const EDIT_BYTES = 1024 * 1024;

const LENGTH: Record<string, string> = { string: "STRLEN", hash: "HLEN", list: "LLEN", set: "SCARD", zset: "ZCARD", stream: "XLEN" };

const str = (v: unknown) => decode(v as Buffer | string | null).text;
const num = (v: unknown) => Number(Buffer.isBuffer(v) ? v.toString() : v);
const list = (v: unknown) => (Array.isArray(v) ? v : []);

/**
 * Grid rows for `names` (in the same order; undefined for keys that are
 * gone): `key`, `type`, `ttl`, and the value or, for small hashes, a column
 * per field. Three round trips whatever the number of keys.
 */
export async function readRecords(reader: Reader, names: string[], prefix: string, signal?: AbortSignal): Promise<(DataRecord | undefined)[]> {
  if (names.length === 0) return [];
  throwIfCancelled(signal);
  const head = await reader.batch(names.flatMap((n) => [["TYPE", n] as [string, string], ["TTL", n] as [string, string]]));
  const types = names.map((_, i) => str(head[i * 2]));
  const ttls = names.map((_, i) => num(head[i * 2 + 1]));
  throwIfCancelled(signal);
  const sized = names.map((n, i) => (LENGTH[types[i]!] ? ([LENGTH[types[i]!]!, n] as [string, string]) : undefined));
  const lengthReplies = await reader.batch(sized.filter((c) => c !== undefined));
  const lengths: number[] = [];
  let at = 0;
  for (const c of sized) lengths.push(c ? num(lengthReplies[at++]) : 0);
  throwIfCancelled(signal);
  const content = names.map((n, i): [string, ...string[]] | undefined => {
    switch (types[i]) {
      case "string":
        return lengths[i]! <= CELL_BYTES ? ["GET", n] : ["GETRANGE", n, "0", String(CELL_BYTES - 1)];
      case "hash":
        return lengths[i]! <= HASH_COLUMNS_MAX ? ["HGETALL", n] : ["HSCAN", n, "0", "COUNT", String(PREVIEW_ITEMS)];
      case "list":
        return ["LRANGE", n, "0", String(PREVIEW_ITEMS - 1)];
      case "set":
        return ["SSCAN", n, "0", "COUNT", String(PREVIEW_ITEMS)];
      case "zset":
        return ["ZRANGE", n, "0", String(PREVIEW_ITEMS - 1), "WITHSCORES"];
      case "stream":
        return ["XRANGE", n, "-", "+", "COUNT", String(PREVIEW_ENTRIES)];
      default:
        return undefined;
    }
  });
  const contentReplies = await reader.batch(content.filter((c) => c !== undefined));
  at = 0;
  return names.map((name, i) => {
    const type = types[i]!;
    if (type === "none") {
      if (content[i]) at++;
      return undefined;
    }
    const reply = content[i] ? contentReplies[at++] : undefined;
    const record: DataRecord = { key: rowKey(name, prefix), type, ttl: ttls[i]! >= 0 ? ttls[i]! : null };
    switch (type) {
      case "string": {
        const text = str(reply);
        record["value"] = lengths[i]! > CELL_BYTES ? `${text}…` : gridValue(text);
        break;
      }
      case "hash":
        if (lengths[i]! <= HASH_COLUMNS_MAX) {
          for (const [f, v] of pairs(list(reply))) record[fieldToColumn(f)] = gridValue(v);
        } else record["value"] = Object.fromEntries(pairs(list(list(reply)[1])).slice(0, PREVIEW_ITEMS));
        break;
      case "list":
        record["value"] = list(reply).map(str);
        break;
      case "set":
        record["value"] = list(list(reply)[1]).map(str).slice(0, PREVIEW_ITEMS);
        break;
      case "zset":
        record["value"] = Object.fromEntries(pairs(list(reply)).map(([m, s]) => [m, score(s)]));
        break;
      case "stream":
        record["value"] = streamEntries(list(reply));
        break;
      default:
        record["value"] = null;
    }
    return record;
  });
}

/** One whole key for the key editor, or undefined when it doesn't exist. */
export async function readKey(reader: Reader, name: string): Promise<KeyEntry | undefined> {
  const [typeReply, ttlReply] = await reader.batch([
    ["TYPE", name],
    ["TTL", name],
  ]);
  const typeName = str(typeReply);
  if (typeName === "none") return undefined;
  const ttlNumber = num(ttlReply);
  const ttl = ttlNumber >= 0 ? ttlNumber : null;
  const lengthCommand = LENGTH[typeName];
  if (!lengthCommand) {
    return { name, ttl, typeName, data: null, length: 0, readOnly: `Tessera can't edit ${typeName} keys here yet. Use the query editor.` };
  }
  const [lengthReply] = await reader.batch([[lengthCommand, name]]);
  const length = num(lengthReply);
  const tooLarge = typeName === "string" ? length > EDIT_BYTES : length > EDIT_ITEMS;
  const last = String((tooLarge ? EDIT_ITEMS : length) - 1);
  let binary = false;
  const text = (v: unknown) => {
    const d = decode(v as Buffer | null);
    binary ||= d.binary;
    return d.text;
  };
  let data: KeyData;
  switch (typeName) {
    case "string": {
      const [v] = await reader.batch([tooLarge ? ["GETRANGE", name, "0", String(EDIT_BYTES - 1)] : ["GET", name]]);
      data = { type: "string", value: text(v) };
      break;
    }
    case "hash": {
      const fields = tooLarge ? await scanAll(reader, ["HSCAN", name], EDIT_ITEMS * 2) : list((await reader.batch([["HGETALL", name]]))[0]);
      const value: Record<string, string> = {};
      for (let i = 0; i + 1 < fields.length; i += 2) value[text(fields[i])] = text(fields[i + 1]);
      data = { type: "hash", value };
      break;
    }
    case "list":
      data = { type: "list", value: list((await reader.batch([["LRANGE", name, "0", last]]))[0]).map(text) };
      break;
    case "set": {
      const members = tooLarge ? await scanAll(reader, ["SSCAN", name], EDIT_ITEMS) : list((await reader.batch([["SMEMBERS", name]]))[0]);
      data = { type: "set", value: members.map(text).sort() };
      break;
    }
    case "zset": {
      const flat = list((await reader.batch([["ZRANGE", name, "0", last, "WITHSCORES"]]))[0]);
      const value: Record<string, ZScore> = {};
      for (let i = 0; i + 1 < flat.length; i += 2) value[text(flat[i])] = score(flat[i + 1]);
      data = { type: "zset", value };
      break;
    }
    default: {
      const entries = list((await reader.batch([["XRANGE", name, "-", "+", "COUNT", String(EDIT_ITEMS)]]))[0]);
      data = {
        type: "stream",
        value: entries.map((e): StreamEntry => {
          const [id, flat] = list(e);
          const fields: Record<string, string> = {};
          const items = list(flat);
          for (let i = 0; i + 1 < items.length; i += 2) fields[text(items[i])] = text(items[i + 1]);
          return { id: text(id), fields };
        }),
      };
    }
  }
  const entry: KeyEntry = { name, ttl, typeName, data, length };
  if (binary) entry.readOnly = "Part of this value isn't text, so it can't be edited here.";
  else if (tooLarge) {
    entry.readOnly =
      typeName === "string"
        ? `This value is larger than ${EDIT_BYTES / 1024 / 1024} MB, so only its start is shown and it can't be edited here.`
        : `This key has ${length.toLocaleString("en-US")} items. The first ${EDIT_ITEMS.toLocaleString("en-US")} are shown, and it can't be edited here.`;
  }
  return entry;
}

/** HSCAN / SSCAN until done or `max` items. */
async function scanAll(reader: Reader, [command, name]: [string, string], max: number): Promise<unknown[]> {
  const out: unknown[] = [];
  let cursor = "0";
  do {
    const [reply] = await reader.batch([[command, name, cursor, "COUNT", "1000"]]);
    cursor = str(list(reply)[0]);
    out.push(...list(list(reply)[1]));
  } while (cursor !== "0" && out.length < max);
  return out.slice(0, max);
}

function pairs(flat: unknown[]): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) out.push([str(flat[i]), str(flat[i + 1])]);
  return out;
}

/** A score as a number, or "inf" / "-inf". */
function score(v: unknown): ZScore {
  const s = str(v);
  if (/^\+?inf$/i.test(s)) return "inf";
  if (/^-inf$/i.test(s)) return "-inf";
  return Number(s);
}

function streamEntries(entries: unknown[]): { id: string; fields: Record<string, unknown> }[] {
  return entries.map((e) => {
    const [id, flat] = list(e);
    return { id: str(id), fields: Object.fromEntries(pairs(list(flat)).map(([f, v]) => [f, gridValue(v)])) };
  });
}
