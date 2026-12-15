import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { checkout } from "./checkout.js";

function fakePool() {
  const client = Object.assign(new EventEmitter(), { release: vi.fn() });
  return { client, pool: { connect: () => Promise.resolve(client as unknown as PoolClient) } };
}

describe("checkout", () => {
  it("survives a connection that drops while on loan, and closes it on release", async () => {
    const { client, pool } = fakePool();
    const loan = await checkout(pool);
    // With no listener, EventEmitter throws on "error": this is the uncaught exception the app used to hit.
    expect(() => client.emit("error", new Error("Connection terminated unexpectedly"))).not.toThrow();
    loan.release(false);
    expect(client.release).toHaveBeenCalledWith(true);
    expect(() => client.emit("error", new Error("late"))).not.toThrow();
  });

  it("returns a healthy connection to the pool without leaving a listener behind", async () => {
    const { client, pool } = fakePool();
    const loan = await checkout(pool);
    loan.release(false);
    expect(client.release).toHaveBeenCalledWith(false);
    expect(client.listenerCount("error")).toBe(0);
  });

  it("closes the connection when asked to", async () => {
    const { client, pool } = fakePool();
    (await checkout(pool)).release(true);
    expect(client.release).toHaveBeenCalledWith(true);
  });
});
