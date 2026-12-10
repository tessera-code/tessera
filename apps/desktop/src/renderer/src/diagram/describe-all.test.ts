import { describe, expect, it } from "vitest";
import type { ObjectInfo, ObjectRef } from "@tessera/core";
import { describeAll } from "./describe-all";

const ref = (name: string): ObjectRef => ({ path: [name], kind: "table" });
const info = (r: ObjectRef): ObjectInfo => ({ ref: r, fields: [], keyFields: [] });
const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

describe("describeAll", () => {
  it("keeps the given order, notes failures and goes on", async () => {
    const refs = ["a", "b", "c", "d", "e"].map(ref);
    let running = 0;
    let most = 0;
    const progress: number[] = [];
    const result = await describeAll(
      refs,
      async (r) => {
        most = Math.max(most, ++running);
        await tick();
        running--;
        if (r.path[0] === "c") throw new Error("permission denied");
        return info(r);
      },
      { concurrency: 2, onProgress: (n) => progress.push(n) },
    );
    expect(result.described.map((d) => d.ref.path[0])).toEqual(["a", "b", "d", "e"]);
    expect(result.failed).toEqual([{ ref: ref("c"), message: "permission denied" }]);
    expect(result.stopped).toBe(false);
    expect(most).toBe(2);
    expect(progress).toEqual([1, 2, 3, 4, 5]);
  });

  it("stops when aborted, keeping what it read", async () => {
    const controller = new AbortController();
    const result = await describeAll(
      ["a", "b", "c", "d"].map(ref),
      async (r) => {
        if (r.path[0] === "b") controller.abort();
        return info(r);
      },
      { concurrency: 1, signal: controller.signal },
    );
    expect(result.described.map((d) => d.ref.path[0])).toEqual(["a", "b"]);
    expect(result.stopped).toBe(true);
  });

  it("has nothing to do for no tables", async () => {
    expect(await describeAll([], async (r) => info(r))).toEqual({ described: [], failed: [], stopped: false });
  });
});
