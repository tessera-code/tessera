import type { DataRecord, FieldInfo, StatementResult } from "@tessera/core";
import { decode, gridValue } from "./values.js";

/** Rows kept per command in the query editor; the rest are dropped and the result is marked truncated. */
export const MAX_QUERY_ROWS = 10_000;

/**
 * A reply as plain JSON: bulk strings as text (or `\x…` hex), integers as
 * numbers (as text beyond 2^53), errors inside EXEC replies as "(error) …".
 * Integer replies arrive as JS strings (ioredis' stringNumbers) and bulk
 * strings as Buffers, which is how the two are told apart.
 */
export function plain(reply: unknown): unknown {
  if (reply === null || reply === undefined) return null;
  if (Buffer.isBuffer(reply)) return decode(reply).text;
  if (typeof reply === "string") {
    const n = Number(reply);
    return /^-?\d+$/.test(reply) && Number.isSafeInteger(n) ? n : reply;
  }
  if (Array.isArray(reply)) return reply.map(plain);
  if (reply instanceof Error) return `(error) ${reply.message}`;
  return reply;
}

const text = (reply: unknown): string => {
  const v = plain(reply);
  return typeof v === "string" ? v : JSON.stringify(v);
};

/** Bulk string replies that are numbers (scores, counters) as numbers. */
const value = (reply: unknown): unknown => {
  const v = plain(reply);
  return typeof v === "string" ? gridValue(v) : v;
};

function pairs(reply: unknown[], keyName: string, valueName: string): DataRecord[] {
  const out: DataRecord[] = [];
  for (let i = 0; i + 1 < reply.length; i += 2) out.push({ [keyName]: text(reply[i]), [valueName]: value(reply[i + 1]) });
  return out;
}

/** A flat [field, value, …] list as one record; a field named like a fixed column gets an "@". */
function fieldsRecord(reply: unknown, reserved: readonly string[]): DataRecord {
  const out: DataRecord = {};
  if (!Array.isArray(reply)) return out;
  for (let i = 0; i + 1 < reply.length; i += 2) {
    const name = text(reply[i]);
    out[reserved.includes(name) || name.startsWith("@") ? `@${name}` : name] = value(reply[i + 1]);
  }
  return out;
}

/** Stream entries ([[id, [f, v, …]], …]) as records. */
const entries = (reply: unknown, extra: DataRecord = {}): DataRecord[] =>
  Array.isArray(reply) ? reply.filter(Array.isArray).map((e) => ({ ...extra, id: text(e[0]), ...fieldsRecord(e[1], ["id", "stream"]) })) : [];

/**
 * One command's reply as rows, shaped by what the command returns:
 * field/value pairs, members with scores, stream entries, search results, …
 * Anything else is one row per item, or one row for a single value.
 * SCAN's next cursor and a search's total go in the result's note.
 */
export function toResults(args: readonly string[], reply: unknown): StatementResult[] {
  const name = (args[0] ?? "").toUpperCase();
  const sub = (args[1] ?? "").toUpperCase();
  const has = (word: string) => args.some((a, i) => i > 0 && a.toUpperCase() === word);

  if (Array.isArray(reply)) {
    switch (name) {
      case "HGETALL":
      case "MEMORY":
      case "XINFO":
      case "FT.INFO":
      case "TS.INFO":
      case "BF.INFO":
      case "CF.INFO":
      case "CMS.INFO":
      case "TOPK.INFO":
      case "TDIGEST.INFO":
      case "VINFO":
        if (name !== "XINFO" || sub === "STREAM") return [table(pairs(reply, "field", "value"))];
        if (name === "XINFO") return [table(reply.map((r) => fieldsRecord(r, [])))];
        break;
      case "CONFIG":
        if (sub === "GET") return [table(pairs(reply, "parameter", "value"))];
        break;
      case "HRANDFIELD":
        if (has("WITHVALUES")) return [table(pairs(reply, "field", "value"))];
        break;
      case "ZRANGE":
      case "ZRANGEBYSCORE":
      case "ZREVRANGE":
      case "ZREVRANGEBYSCORE":
      case "ZRANDMEMBER":
      case "ZUNION":
      case "ZINTER":
      case "ZDIFF":
        if (has("WITHSCORES")) return [table(pairs(reply, "member", "score"))];
        break;
      case "ZPOPMIN":
      case "ZPOPMAX":
        return [table(pairs(reply, "member", "score"))];
      case "XRANGE":
      case "XREVRANGE":
      case "XCLAIM":
        return [table(entries(reply))];
      case "XREAD":
      case "XREADGROUP":
        return [table(reply.flatMap((s) => (Array.isArray(s) ? entries(s[1], { stream: text(s[0]) }) : [])))];
      case "SCAN":
      case "HSCAN":
      case "SSCAN":
      case "ZSCAN": {
        const [cursor, items] = reply as [unknown, unknown];
        const list = Array.isArray(items) ? items : [];
        const rows =
          name === "SCAN"
            ? list.map((k) => ({ key: text(k) }))
            : name === "SSCAN"
              ? list.map((m) => ({ member: text(m) }))
              : pairs(list, name === "HSCAN" ? "field" : "member", name === "HSCAN" ? "value" : "score");
        const next = text(cursor);
        return [{ ...table(rows), note: next === "0" ? "Scan complete (cursor 0)" : `Next cursor: ${next}` }];
      }
      case "FT.SEARCH": {
        const rows: DataRecord[] = [];
        const scores = has("WITHSCORES");
        const content = !has("NOCONTENT");
        let i = 1;
        while (i < reply.length) {
          const row: DataRecord = { key: text(reply[i++]) };
          if (scores) row["score"] = value(reply[i++]);
          if (content && Array.isArray(reply[i])) Object.assign(row, fieldsRecord(reply[i++], scores ? ["key", "score"] : ["key"]));
          rows.push(row);
        }
        const total = plain(reply[0]);
        return [{ ...table(rows), note: `${typeof total === "number" ? total.toLocaleString("en-US") : String(total)} ${total === 1 ? "match" : "matches"} in all` }];
      }
      case "FT.AGGREGATE": {
        const body = has("WITHCURSOR") && Array.isArray(reply[0]) ? (reply[0] as unknown[]) : reply;
        return [table(body.slice(1).map((r) => fieldsRecord(r, [])))];
      }
    }
    // Rows of the same length (e.g. GEOPOS, SORT … GET) as numbered columns; anything else one item per row.
    const width = reply.every((r) => Array.isArray(r) && !r.some(Array.isArray)) ? (reply[0] as unknown[] | undefined)?.length : undefined;
    if (width && reply.every((r) => (r as unknown[]).length === width)) {
      return [table(reply.map((r) => Object.fromEntries((r as unknown[]).map((v, i) => [String(i + 1), value(v)]))))];
    }
    return [table(reply.map((r) => ({ value: plain(r) })))];
  }

  if (Buffer.isBuffer(reply)) {
    if (name === "INFO") return [table(infoRows(decode(reply).text))];
    if (name === "CLIENT" && sub === "LIST") return [table(clientRows(decode(reply).text))];
  }
  return [table([{ value: plain(reply) }])];
}

/** INFO's "# Section" and "field:value" lines. */
export function infoRows(info: string): DataRecord[] {
  const rows: DataRecord[] = [];
  let section = "";
  for (const raw of info.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) section = line.slice(1).trim();
    else {
      const at = line.indexOf(":");
      if (at > 0) rows.push({ section, field: line.slice(0, at), value: gridValue(line.slice(at + 1)) });
    }
  }
  return rows;
}

/** CLIENT LIST's "id=1 addr=… name=…" lines. */
function clientRows(list: string): DataRecord[] {
  return list
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((line) => Object.fromEntries(line.trim().split(" ").map((pair) => {
      const at = pair.indexOf("=");
      return at < 0 ? [pair, null] : [pair.slice(0, at), gridValue(pair.slice(at + 1))];
    })));
}

/** Records with their fields (in first-seen order), keeping at most MAX_QUERY_ROWS. */
export function table(records: DataRecord[]): StatementResult {
  const kept = records.slice(0, MAX_QUERY_ROWS);
  const result: StatementResult = { fields: fieldsOf(kept), records: kept };
  if (records.length > kept.length) result.truncated = true;
  return result;
}

/** Fields of records in first-seen order, typed as number, text or mixed. */
export function fieldsOf(records: readonly DataRecord[]): FieldInfo[] {
  const kinds = new Map<string, Set<string>>();
  const present = new Map<string, number>();
  for (const r of records) {
    for (const [k, v] of Object.entries(r)) {
      if (!kinds.has(k)) kinds.set(k, new Set());
      present.set(k, (present.get(k) ?? 0) + (v === null || v === undefined ? 0 : 1));
      if (v !== null && v !== undefined) kinds.get(k)!.add(typeof v === "number" ? "number" : typeof v === "string" ? "text" : "json");
    }
  }
  return [...kinds].map(([name, set]) => ({
    name,
    type: set.size === 1 ? [...set][0]! : set.size === 0 ? "text" : "mixed",
    nullable: (present.get(name) ?? 0) < records.length,
    isPrimaryKey: false,
  }));
}
