import { describe, expect, it, vi } from "vitest";
import { checkoutIdFrom, claimLicence, requestResend } from "./licence-api";

const ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const noSleep = async () => undefined;

describe("checkoutIdFrom", () => {
  it("reads a well-formed checkout id", () => {
    expect(checkoutIdFrom(`?checkout_id=${ID}`)).toBe(ID);
    expect(checkoutIdFrom("?checkout_id={CHECKOUT_ID}")).toBeUndefined();
    expect(checkoutIdFrom("")).toBeUndefined();
  });
});

describe("claimLicence", () => {
  it("asks again while pending, then returns the key", async () => {
    const answers = [json(202, { status: "pending" }), json(202, { status: "pending" }), json(200, { status: "ready", key: "TESSERA1.a.b", email: "ada@example.com" })];
    const fetchFn = vi.fn(async () => answers.shift()!);
    const result = await claimLicence(ID, { fetchFn: fetchFn as unknown as typeof fetch, sleep: noSleep });
    expect(result).toEqual({ status: "ready", key: "TESSERA1.a.b", email: "ada@example.com" });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect((fetchFn.mock.calls[0] as unknown as [string])[0]).toBe(`/api/claim?checkout_id=${ID}`);
  });

  it("gives up after the last attempt with pending", async () => {
    const fetchFn = vi.fn(async () => json(202, { status: "pending" }));
    expect(await claimLicence(ID, { fetchFn: fetchFn as unknown as typeof fetch, attempts: 3, sleep: noSleep })).toEqual({ status: "pending" });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("reports the service's error, or a network failure", async () => {
    const failing = (async () => json(502, { error: "Couldn't reach the payment provider." })) as unknown as typeof fetch;
    expect(await claimLicence(ID, { fetchFn: failing, sleep: noSleep })).toEqual({ status: "error", message: "Couldn't reach the payment provider." });
    const offline = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    expect(await claimLicence(ID, { fetchFn: offline, sleep: noSleep })).toMatchObject({ status: "error" });
  });
});

describe("requestResend", () => {
  it("posts the trimmed address", async () => {
    const fetchFn = vi.fn(async () => json(202, { status: "sent-if-found" }));
    expect(await requestResend(" ada@example.com ", fetchFn as unknown as typeof fetch)).toEqual({ ok: true });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/resend");
    expect(JSON.parse(init.body as string)).toEqual({ email: "ada@example.com" });
  });

  it("passes on the service's message, with a fallback for answers that aren't JSON", async () => {
    expect(await requestResend("x", (async () => json(400, { error: "Enter the email address you bought Tessera with." })) as unknown as typeof fetch)).toEqual({
      ok: false,
      message: "Enter the email address you bought Tessera with.",
    });
    expect(await requestResend("x", (async () => new Response("<html>", { status: 500 })) as unknown as typeof fetch)).toEqual({
      ok: false,
      message: "The licence service answered 500. Try again in a minute.",
    });
  });
});
