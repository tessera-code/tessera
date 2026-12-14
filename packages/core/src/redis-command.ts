import { PAID_STATEMENTS, type StatementAnalysis } from "./adapter.js";

/**
 * Redis commands as the query editor takes them: one command per line,
 * written as in redis-cli. Arguments are separated by spaces; "double quotes"
 * allow \n, \r, \t, \", \\ and \xHH escapes, 'single quotes' allow \'.
 * Lines starting with # are comments.
 */

export interface RedisStatement {
  text: string;
  /** Offsets of the command in the whole text. */
  start: number;
  end: number;
}

/** The commands in `text`, one per non-empty, non-comment line. */
export function splitRedisCommands(text: string): RedisStatement[] {
  const out: RedisStatement[] = [];
  let start = 0;
  for (const line of text.split("\n")) {
    const lead = line.length - line.trimStart().length;
    const body = line.trim();
    if (body && !body.startsWith("#")) out.push({ text: body, start: start + lead, end: start + lead + body.length });
    start += line.length + 1;
  }
  return out;
}

/** The command on the cursor's line, or on the nearest line above it. */
export function redisStatementAt(text: string, offset: number): RedisStatement | undefined {
  const all = splitRedisCommands(text);
  const newline = text.indexOf("\n", offset);
  const lineEnd = newline === -1 ? text.length : newline;
  return all.findLast((s) => s.start <= lineEnd) ?? all[0];
}

/** Splits one command line into its arguments. Throws `SyntaxError` on an unclosed quote. */
export function parseRedisCommand(line: string): string[] {
  return tokenize(line).map((parts) => parts.map((p) => (typeof p === "number" ? String.fromCharCode(p) : p)).join(""));
}

/**
 * The arguments as the bytes to send: text as UTF-8, and each \xHH escape as
 * that one byte, so binary values can be written.
 */
export function parseRedisCommandBytes(line: string): Uint8Array[] {
  const encoder = new TextEncoder();
  return tokenize(line).map((parts) => {
    const bytes: number[] = [];
    for (const p of parts) {
      if (typeof p === "number") bytes.push(p);
      else bytes.push(...encoder.encode(p));
    }
    return Uint8Array.from(bytes);
  });
}

/** Each argument as runs of text and single bytes (from \xHH escapes). */
function tokenize(line: string): (string | number)[][] {
  const args: (string | number)[][] = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    while (i < n && /\s/.test(line[i]!)) i++;
    if (i >= n) break;
    const arg: (string | number)[] = [];
    let quoted = false;
    while (i < n && !/\s/.test(line[i]!)) {
      const c = line[i]!;
      if (c === '"') {
        quoted = true;
        i++;
        let closed = false;
        while (i < n) {
          const d = line[i]!;
          if (d === "\\" && i + 1 < n) {
            const e = line[i + 1]!;
            if (e === "x" && /^[0-9a-fA-F]{2}$/.test(line.slice(i + 2, i + 4))) {
              arg.push(parseInt(line.slice(i + 2, i + 4), 16));
              i += 4;
              continue;
            }
            arg.push(e === "n" ? "\n" : e === "r" ? "\r" : e === "t" ? "\t" : e === "b" ? "\b" : e === "a" ? "\x07" : e);
            i += 2;
            continue;
          }
          if (d === '"') {
            closed = true;
            i++;
            break;
          }
          arg.push(d);
          i++;
        }
        if (!closed) throw new SyntaxError("A double quote isn't closed.");
      } else if (c === "'") {
        quoted = true;
        i++;
        let closed = false;
        while (i < n) {
          const d = line[i]!;
          if (d === "\\" && line[i + 1] === "'") {
            arg.push("'");
            i += 2;
            continue;
          }
          if (d === "'") {
            closed = true;
            i++;
            break;
          }
          arg.push(d);
          i++;
        }
        if (!closed) throw new SyntaxError("A single quote isn't closed.");
      } else {
        arg.push(c);
        i++;
      }
    }
    if (arg.length > 0 || quoted) args.push(arg);
  }
  return args;
}

/** Commands with a subcommand, named as "CONFIG GET" etc. */
const CONTAINERS = new Set([
  "ACL", "CLIENT", "CLUSTER", "COMMAND", "CONFIG", "DEBUG", "FUNCTION", "LATENCY", "MEMORY", "MODULE", "OBJECT", "PUBSUB",
  "SCRIPT", "SLOWLOG", "XGROUP", "XINFO",
]);

const READS = new Set(
  `GET MGET GETRANGE SUBSTR STRLEN LCS EXISTS TYPE TTL PTTL EXPIRETIME PEXPIRETIME KEYS SCAN RANDOMKEY DBSIZE DUMP TOUCH
  HGET HMGET HGETALL HKEYS HVALS HLEN HEXISTS HSTRLEN HSCAN HRANDFIELD HTTL HPTTL HEXPIRETIME HPEXPIRETIME
  LRANGE LINDEX LLEN LPOS SMEMBERS SISMEMBER SMISMEMBER SCARD SRANDMEMBER SSCAN SINTER SUNION SDIFF SINTERCARD
  ZRANGE ZRANGEBYSCORE ZRANGEBYLEX ZREVRANGE ZREVRANGEBYSCORE ZREVRANGEBYLEX ZSCORE ZMSCORE ZCARD ZCOUNT ZLEXCOUNT ZRANK ZREVRANK
  ZSCAN ZRANDMEMBER ZINTER ZUNION ZDIFF ZINTERCARD XRANGE XREVRANGE XLEN XREAD XPENDING
  GETBIT BITCOUNT BITPOS BITFIELD_RO PFCOUNT GEOPOS GEODIST GEOHASH GEORADIUS_RO GEORADIUSBYMEMBER_RO GEOSEARCH
  SORT_RO EVAL_RO EVALSHA_RO FCALL_RO INFO TIME LASTSAVE ROLE LOLWUT
  ACL|WHOAMI ACL|LIST ACL|USERS ACL|CAT ACL|GETUSER ACL|LOG ACL|DRYRUN CLIENT|LIST CLIENT|INFO CLIENT|GETNAME CLIENT|ID
  CLUSTER|INFO CLUSTER|NODES CLUSTER|SLOTS CLUSTER|SHARDS CLUSTER|MYID CLUSTER|KEYSLOT CLUSTER|COUNTKEYSINSLOT
  COMMAND|COUNT COMMAND|DOCS COMMAND|INFO COMMAND|LIST COMMAND|GETKEYS CONFIG|GET FUNCTION|LIST FUNCTION|DUMP FUNCTION|STATS
  LATENCY|LATEST LATENCY|HISTORY LATENCY|DOCTOR LATENCY|GRAPH MEMORY|USAGE MEMORY|STATS MEMORY|DOCTOR MODULE|LIST
  OBJECT|ENCODING OBJECT|FREQ OBJECT|IDLETIME OBJECT|REFCOUNT PUBSUB|CHANNELS PUBSUB|NUMSUB PUBSUB|NUMPAT PUBSUB|SHARDCHANNELS
  SCRIPT|EXISTS SLOWLOG|GET SLOWLOG|LEN XINFO|STREAM XINFO|GROUPS XINFO|CONSUMERS
  JSON.GET JSON.MGET JSON.TYPE JSON.STRLEN JSON.ARRLEN JSON.ARRINDEX JSON.OBJKEYS JSON.OBJLEN JSON.RESP JSON.DEBUG
  FT.SEARCH FT.AGGREGATE FT.INFO FT._LIST FT.EXPLAIN FT.EXPLAINCLI FT.PROFILE FT.TAGVALS FT.SPELLCHECK FT.SUGGET FT.SUGLEN
  FT.DICTDUMP FT.SYNDUMP TS.GET TS.MGET TS.RANGE TS.REVRANGE TS.MRANGE TS.MREVRANGE TS.INFO TS.QUERYINDEX
  BF.EXISTS BF.MEXISTS BF.INFO BF.CARD CF.EXISTS CF.MEXISTS CF.COUNT CF.INFO CMS.QUERY CMS.INFO TOPK.QUERY TOPK.LIST TOPK.INFO
  TDIGEST.QUANTILE TDIGEST.CDF TDIGEST.MIN TDIGEST.MAX TDIGEST.INFO TDIGEST.RANK TDIGEST.REVRANK TDIGEST.BYRANK TDIGEST.BYREVRANK
  TDIGEST.TRIMMED_MEAN VSIM VEMB VCARD VDIM VINFO VGETATTR VLINKS VRANDMEMBER`.split(/\s+/),
);

/** Session commands: change nothing stored, so they run on read-only connections. */
const CONTROLS = new Set(
  `PING ECHO SELECT MULTI EXEC DISCARD WATCH UNWATCH READONLY READWRITE CLIENT|SETNAME CLIENT|SETINFO CLIENT|NO-EVICT
  CLIENT|NO-TOUCH CLIENT|REPLY CLIENT|TRACKING`.split(/\s+/),
);

/** Commands that would leave the query editor's connection in a state it can't show, or put a password in the history. */
const REFUSED: Record<string, string> = {
  SUBSCRIBE: "Subscribing isn't supported in the query editor.",
  PSUBSCRIBE: "Subscribing isn't supported in the query editor.",
  SSUBSCRIBE: "Subscribing isn't supported in the query editor.",
  MONITOR: "MONITOR isn't supported in the query editor.",
  SYNC: "Replication commands aren't supported in the query editor.",
  PSYNC: "Replication commands aren't supported in the query editor.",
  AUTH: "Sign in through the connection's settings, so the password stays in the system keychain and out of the query history.",
  HELLO: "HELLO isn't supported in the query editor.",
  QUIT: "QUIT would close the query editor's connection.",
  RESET: "RESET isn't supported in the query editor.",
};

const DESTRUCTIVE: Record<string, string> = {
  FLUSHDB: "FLUSHDB deletes every key in the database.",
  FLUSHALL: "FLUSHALL deletes every key in every database.",
  SWAPDB: "SWAPDB swaps two whole databases.",
  SHUTDOWN: "SHUTDOWN stops the server.",
  "FUNCTION|FLUSH": "FUNCTION FLUSH deletes every function library.",
  DEBUG: "DEBUG commands can crash or corrupt the server.",
};

/** The command's name for messages and analysis, e.g. "GET" or "CONFIG GET". */
export function redisCommandName(args: readonly string[]): string {
  const first = (args[0] ?? "").toUpperCase();
  if (CONTAINERS.has(first) && args[1]) return `${first} ${args[1].toUpperCase()}`;
  return first;
}

/** Why the query editor won't run this command, if it won't. */
export function refusedRedisCommand(args: readonly string[]): string | undefined {
  return REFUSED[(args[0] ?? "").toUpperCase()];
}

/**
 * Commands that use paid functionality on remote servers (ADR 0002): user management,
 * snapshots (backup) and replication. Keys are data, so writing them is free.
 */
const REDIS_PAID: Record<string, string> = {
  "ACL|SETUSER": PAID_STATEMENTS.users,
  "ACL|DELUSER": PAID_STATEMENTS.users,
  "ACL|LOAD": PAID_STATEMENTS.users,
  "ACL|SAVE": PAID_STATEMENTS.users,
  SAVE: PAID_STATEMENTS.backup,
  BGSAVE: PAID_STATEMENTS.backup,
  REPLICAOF: PAID_STATEMENTS.replication,
  SLAVEOF: PAID_STATEMENTS.replication,
  FAILOVER: PAID_STATEMENTS.replication,
};

/**
 * What each command in `text` does. Commands Tessera doesn't know count as
 * writes, so read-only connections only run commands known to be reads.
 * Lines that don't parse are reported as writes too; running them fails.
 */
export function analyzeRedis(text: string): StatementAnalysis[] {
  return splitRedisCommands(text).map(({ text: line }) => {
    let args: string[];
    try {
      args = parseRedisCommand(line);
    } catch {
      return { text: line, command: line.split(/\s/)[0]!.toUpperCase(), kind: "write" };
    }
    const command = redisCommandName(args);
    const id = command.replace(" ", "|");
    const kind = CONTROLS.has(id) ? "control" : READS.has(id) || isReadOnlyVariant(args) ? "read" : "write";
    const analysis: StatementAnalysis = { text: line, command, kind };
    const destructive = DESTRUCTIVE[id] ?? DESTRUCTIVE[command.split(" ")[0]!];
    if (destructive) analysis.destructive = destructive;
    const paid = REDIS_PAID[id] ?? REDIS_PAID[command.split(" ")[0]!];
    if (paid) analysis.paid = paid;
    return analysis;
  });
}

/** SORT without STORE, and GEORADIUS(BYMEMBER) without STORE / STOREDIST, only read. */
function isReadOnlyVariant(args: readonly string[]): boolean {
  const name = (args[0] ?? "").toUpperCase();
  if (!["SORT", "GEORADIUS", "GEORADIUSBYMEMBER"].includes(name)) return false;
  return !args.slice(1).some((a) => /^(STORE|STOREDIST)$/i.test(a));
}
