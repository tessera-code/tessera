import { describe, expect, it } from "vitest";
import { keyDataProblem } from "./key-value.js";
import { analyzeRedis, parseRedisCommand, parseRedisCommandBytes, redisCommandName, redisStatementAt, refusedRedisCommand, splitRedisCommands } from "./redis-command.js";

describe("Redis commands", () => {
  it("splits arguments as redis-cli does", () => {
    expect(parseRedisCommand(`SET greeting "hello world"`)).toEqual(["SET", "greeting", "hello world"]);
    expect(parseRedisCommand(`SET k "a\\"b\\n\\x41"`)).toEqual(["SET", "k", 'a"b\nA']);
    expect(parseRedisCommand(`SET k 'it\\'s' ""`)).toEqual(["SET", "k", "it's", ""]);
    expect(parseRedisCommand("  HSET   h  f  v  ")).toEqual(["HSET", "h", "f", "v"]);
    expect(() => parseRedisCommand(`GET "open`)).toThrow(/double quote/);
    // \xHH is one byte when sent, so binary values can be written; other text is UTF-8.
    expect([...parseRedisCommandBytes(`SET k "\\xff\\x00é"`)[2]!]).toEqual([0xff, 0x00, 0xc3, 0xa9]);
  });

  it("takes one command per line, skipping blanks and comments, and finds the one at the cursor", () => {
    const text = "# setup\nSET a 1\n\n  GET a\n";
    expect(splitRedisCommands(text).map((s) => s.text)).toEqual(["SET a 1", "GET a"]);
    expect(redisStatementAt(text, text.indexOf("GET") + 1)?.text).toBe("GET a");
    expect(redisStatementAt(text, text.indexOf("SET"))?.text).toBe("SET a 1");
    // On the blank line: the command above.
    expect(redisStatementAt(text, text.indexOf("\n\n") + 1)?.text).toBe("SET a 1");
    expect(redisStatementAt(text, 2)?.text).toBe("SET a 1");
  });

  it("classifies reads, writes and session commands, and flags ones that wipe data", () => {
    const kinds = (text: string) => analyzeRedis(text).map((s) => `${s.command}:${s.kind}${s.destructive ? "!" : ""}`);
    expect(kinds("GET a\nhgetall h\nSCAN 0 MATCH x:*\nCONFIG GET maxmemory\nFT.SEARCH idx *")).toEqual([
      "GET:read",
      "HGETALL:read",
      "SCAN:read",
      "CONFIG GET:read",
      "FT.SEARCH:read",
    ]);
    expect(kinds("SET a 1\nCONFIG SET maxmemory 1\nSORT l STORE d\nSORT l\nSOMETHINGNEW x")).toEqual([
      "SET:write",
      "CONFIG SET:write",
      "SORT:write",
      "SORT:read",
      "SOMETHINGNEW:write",
    ]);
    expect(kinds("PING\nSELECT 2\nMULTI\nEXEC")).toEqual(["PING:control", "SELECT:control", "MULTI:control", "EXEC:control"]);
    expect(kinds("FLUSHDB\nflushall async")).toEqual(["FLUSHDB:write!", "FLUSHALL:write!"]);
    expect(redisCommandName(["client", "list"])).toBe("CLIENT LIST");
    expect(refusedRedisCommand(["auth", "secret"])).toMatch(/keychain/);
    expect(refusedRedisCommand(["GET", "a"])).toBeUndefined();
  });
});

describe("key values", () => {
  it("accepts each type's shape and says what's wrong otherwise", () => {
    expect(keyDataProblem({ type: "hash", value: { a: "1" } }, true)).toBeUndefined();
    expect(keyDataProblem({ type: "hash", value: {} }, false)).toMatch(/at least one field/);
    expect(keyDataProblem({ type: "hash", value: { a: 1 as unknown as string } }, false)).toMatch(/"a" must be text/);
    expect(keyDataProblem({ type: "set", value: ["a", "a"] }, true)).toMatch(/twice/);
    expect(keyDataProblem({ type: "zset", value: { a: 1.5, b: "inf" } }, true)).toBeUndefined();
    expect(keyDataProblem({ type: "zset", value: { a: "x" as never } }, true)).toMatch(/score of "a"/);
    expect(keyDataProblem({ type: "stream", value: [] }, false)).toBeUndefined();
    expect(keyDataProblem({ type: "stream", value: [] }, true)).toMatch(/at least one entry/);
    expect(keyDataProblem({ type: "stream", value: [{ id: "12-x", fields: { a: "1" } }] }, true)).toMatch(/isn't valid/);
    expect(keyDataProblem({ type: "stream", value: [{ id: "*", fields: { a: "1" } }] }, true)).toBeUndefined();
  });
});
