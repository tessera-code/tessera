import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { TesseraError } from "@tessera/core";
import { describeTarget, normalizeError, toIpcError } from "./errors";
import { isTrustedUrl, wrapHandler } from "./ipc-handler";
import { imageDataSchema, imageFileNameSchema, objectRefSchema, readOptionsSchema } from "./ipc-schemas";

describe("wrapHandler", () => {
  const add = wrapHandler([z.number(), z.number()], (a, b) => a + b);

  it("validates arguments and wraps the result", async () => {
    expect(await add(true, [2, 3])).toEqual({ ok: true, value: 5 });
  });

  it("rejects invalid, missing and extra arguments", async () => {
    expect(await add(true, [2, "3"])).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await add(true, [2])).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await add(true, [1, 2, 3])).toMatchObject({ ok: false, error: { code: "invalid-input", message: "Too many arguments." } });
  });

  it("refuses untrusted senders without running the handler", async () => {
    const handler = vi.fn();
    const result = await wrapHandler([], handler)(false, []);
    expect(result).toMatchObject({ ok: false, error: { code: "permission-denied" } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns expected errors with their code", async () => {
    const failing = wrapHandler([], () => {
      throw new TesseraError("auth-failed", "Wrong password.", { detail: "28P01" });
    });
    expect(await failing(true, [])).toEqual({
      ok: false,
      error: { code: "auth-failed", message: "Wrong password.", detail: "28P01" },
    });
  });

  it("hides unexpected errors behind a generic message and logs them", async () => {
    const log = vi.fn();
    const failing = wrapHandler([], async () => {
      throw new TypeError("x is undefined");
    }, log);
    expect(await failing(true, [])).toMatchObject({
      ok: false,
      error: { code: "internal", message: expect.stringContaining("Something went wrong"), detail: "x is undefined" },
    });
    expect(log).toHaveBeenCalled();
  });
});

describe("isTrustedUrl", () => {
  it("trusts the bundled app and the dev server only", () => {
    expect(isTrustedUrl("file:///C:/app/out/renderer/index.html", undefined)).toBe(true);
    expect(isTrustedUrl("http://localhost:5173/", "http://localhost:5173")).toBe(true);
    expect(isTrustedUrl("http://localhost:5173/", undefined)).toBe(false);
    expect(isTrustedUrl("https://evil.example.com/", "http://localhost:5173")).toBe(false);
    expect(isTrustedUrl(undefined, undefined)).toBe(false);
  });
});

describe("errors", () => {
  it("normalizes network errors with the connection's host", () => {
    const err = normalizeError(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }), { options: { host: "db", port: 5432 } });
    expect(err).toMatchObject({ code: "unreachable", message: expect.stringContaining("db:5432") });
  });

  it("leaves TesseraErrors and unknown errors as they are", () => {
    const tessera = new TesseraError("timeout", "slow");
    const unknown = new Error("weird");
    expect(normalizeError(tessera)).toBe(tessera);
    expect(normalizeError(unknown)).toBe(unknown);
  });

  it("describes the target", () => {
    expect(describeTarget({ options: { host: "h", port: 1 } })).toBe("h:1");
    expect(describeTarget({ options: { host: "h" } })).toBe("h");
    expect(describeTarget({ options: { file: "x.db" } })).toBe("the database server");
  });

  it("omits detail when there is none", () => {
    expect(toIpcError(new TesseraError("timeout", "slow"))).toEqual({ code: "timeout", message: "slow" });
  });
});

describe("IPC schemas", () => {
  it("accepts well-formed refs and read options and rejects oversized ones", () => {
    expect(objectRefSchema.safeParse({ path: ["demo", "customers"], kind: "table" }).success).toBe(true);
    expect(objectRefSchema.safeParse({ path: [], kind: "table" }).success).toBe(false);
    expect(objectRefSchema.safeParse({ path: ["a"], kind: "table", extra: 1 }).success).toBe(false);
    expect(readOptionsSchema.safeParse({ limit: 100, sort: [{ field: "id", direction: "asc" }] }).success).toBe(true);
    expect(readOptionsSchema.safeParse({ limit: 1_000_000 }).success).toBe(false);
    expect(readOptionsSchema.safeParse({ limit: 10, filters: [{ field: "a", op: "like" }] }).success).toBe(false);
  });

  it("accepts SVG and PNG pictures with bare file names only", () => {
    expect(imageFileNameSchema.safeParse("shop.public ER diagram.svg").success).toBe(true);
    expect(imageFileNameSchema.safeParse("diagram.PNG").success).toBe(true);
    expect(imageFileNameSchema.safeParse("../diagram.svg").success).toBe(false);
    expect(imageFileNameSchema.safeParse("diagram.exe").success).toBe(false);
    expect(imageDataSchema.safeParse("<svg/>").success).toBe(true);
    expect(imageDataSchema.safeParse(new Uint8Array([137, 80])).success).toBe(true);
    expect(imageDataSchema.safeParse(42).success).toBe(false);
  });
});
