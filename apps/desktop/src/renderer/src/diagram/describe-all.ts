import type { ObjectInfo, ObjectRef } from "@tessera/core";

export interface DescribedTables {
  /** In the order the tables were given. */
  described: ObjectInfo[];
  failed: { ref: ObjectRef; message: string }[];
  /** True when `signal` stopped the work before every table was read. */
  stopped: boolean;
}

/**
 * Describes every table, a few at a time. A table that fails is noted and
 * the rest go on; aborting `signal` stops, keeping what was read so far.
 */
export async function describeAll(
  refs: ObjectRef[],
  describe: (ref: ObjectRef) => Promise<ObjectInfo>,
  { concurrency = 4, signal, onProgress }: { concurrency?: number; signal?: AbortSignal; onProgress?: (done: number) => void } = {},
): Promise<DescribedTables> {
  const results: (ObjectInfo | undefined)[] = new Array(refs.length);
  const failed: { index: number; ref: ObjectRef; message: string }[] = [];
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < refs.length && !signal?.aborted) {
      const index = next++;
      const ref = refs[index]!;
      try {
        results[index] = await describe(ref);
      } catch (err) {
        failed.push({ index, ref, message: err instanceof Error ? err.message : String(err) });
      }
      onProgress?.(++done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, refs.length) }, worker));
  return {
    described: results.filter((r): r is ObjectInfo => r !== undefined),
    failed: failed.sort((a, b) => a.index - b.index).map(({ ref, message }) => ({ ref, message })),
    stopped: done < refs.length,
  };
}
