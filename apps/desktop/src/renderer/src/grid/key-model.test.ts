import { describe, expect, it } from "vitest";
import { describeLength, groupPrefix, keyText, newKeyText, parseKeyText, parseTtl } from "./key-model";

describe("key editor", () => {
  it("edits strings as text and everything else as JSON", () => {
    expect(keyText({ type: "string", value: "a\nb" })).toBe("a\nb");
    expect(keyText({ type: "list", value: ["a"] })).toBe('[\n  "a"\n]');
    for (const type of ["string", "hash", "list", "set", "zset", "stream"] as const) {
      expect(parseKeyText(type, newKeyText(type), true)).toMatchObject({ ok: true, data: { type } });
    }
  });

  it("says what's wrong, and where for JSON mistakes", () => {
    expect(parseKeyText("hash", '{ "a": }', false)).toMatchObject({ ok: false, line: 1, message: /Expected a value/ });
    expect(parseKeyText("list", '{ "a": "b" }', false)).toMatchObject({ ok: false, message: /array/ });
    expect(parseKeyText("hash", '{ "a": 1 }', false)).toMatchObject({ ok: false, message: /"a" must be text/ });
  });

  it("reads TTLs, group prefixes and sizes", () => {
    expect(parseTtl("")).toEqual({ ok: true, ttl: null });
    expect(parseTtl(" 60 ")).toEqual({ ok: true, ttl: 60 });
    expect(parseTtl("1.5")).toMatchObject({ ok: false });
    expect(parseTtl("0")).toMatchObject({ ok: false });
    expect(groupPrefix({ path: ["db0", "user:*"], kind: "keyPattern" })).toBe("user:");
    expect(groupPrefix({ path: ["db0", "*"], kind: "keyPattern" })).toBe("");
    expect(describeLength("stream", 1)).toBe("1 entry");
    expect(describeLength("hash", 3)).toBe("3 fields");
  });
});
