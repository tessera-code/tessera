import { describe, expect, it } from "vitest";
import { CancelledError, fromNetworkError, isErrorCode, isTesseraError, ReadOnlyConnectionError, TesseraError, throwIfCancelled } from "./errors.js";

const nodeError = (code: string, message = `connect ${code}`) => Object.assign(new Error(message), { code });

describe("fromNetworkError", () => {
  it.each([
    ["ECONNREFUSED", "unreachable", /server is running/],
    ["ENOTFOUND", "unreachable", /host name/],
    ["EAI_AGAIN", "unreachable", /host name/],
    ["EHOSTUNREACH", "unreachable", /VPN or SSH tunnel/],
    ["ECONNRESET", "unreachable", /closed unexpectedly/],
    ["ETIMEDOUT", "timeout", /timed out/],
    ["SELF_SIGNED_CERT_IN_CHAIN", "unreachable", /certificate/],
  ])("maps %s to %s", (code, expected, message) => {
    const err = fromNetworkError(nodeError(code), "db.example.com:5432");
    expect(err?.code).toBe(expected);
    expect(err?.message).toMatch(message);
    expect(err?.message).toContain("db.example.com:5432");
    expect(err?.detail).toBe(`connect ${code}`);
  });

  it("leaves other errors alone", () => {
    expect(fromNetworkError(new Error("syntax error"), "x")).toBeUndefined();
    expect(fromNetworkError(nodeError("28P01"), "x")).toBeUndefined();
    expect(fromNetworkError("text", "x")).toBeUndefined();
    expect(fromNetworkError(null, "x")).toBeUndefined();
  });
});

describe("TesseraError", () => {
  it("carries a code, message and detail", () => {
    const cause = new Error("driver said no");
    const err = new TesseraError("auth-failed", "Wrong password.", { detail: "28P01", cause });
    expect(isTesseraError(err)).toBe(true);
    expect(err).toMatchObject({ code: "auth-failed", message: "Wrong password.", detail: "28P01", cause });
  });

  it("has subclasses with fixed codes", () => {
    expect(new ReadOnlyConnectionError("Prod").code).toBe("read-only");
    expect(new ReadOnlyConnectionError("Prod").message).toContain('"Prod" is read-only');
    expect(new CancelledError().code).toBe("cancelled");
  });

  it("knows its codes", () => {
    expect(isErrorCode("timeout")).toBe(true);
    expect(isErrorCode("nope")).toBe(false);
  });
});

describe("throwIfCancelled", () => {
  it("throws only once the signal is aborted", () => {
    const controller = new AbortController();
    expect(() => throwIfCancelled(controller.signal)).not.toThrow();
    expect(() => throwIfCancelled(undefined)).not.toThrow();
    controller.abort();
    expect(() => throwIfCancelled(controller.signal)).toThrow(CancelledError);
  });
});
