import type { DiffStatus } from "@tessera/core";
import type { ComparedObject } from "../../../shared/ipc";

/** What the migration does to an object of the target, as a short badge. */
export const STATUS_LABEL: Record<DiffStatus, string> = {
  added: "Create",
  removed: "Drop",
  changed: "Alter",
  same: "Same",
};

export const STATUS_HELP: Record<DiffStatus, string> = {
  added: "Only in the source: the script creates it.",
  removed: "Only in the target: the script drops it.",
  changed: "Different: the script changes the target's to match.",
  same: "The same in both.",
};

export const objectKey = (o: Pick<ComparedObject, "kind" | "name">): string => `${o.kind}:${o.name}`;

/** The objects to list: differences, plus unchanged ones when asked for. */
export function visibleObjects(objects: readonly ComparedObject[], showSame: boolean): ComparedObject[] {
  return showSame ? [...objects] : objects.filter((o) => o.status !== "same");
}

/** One line about the result, e.g. "3 differences: 1 to create, 2 to alter. 4 the same." */
export function summarize(objects: readonly ComparedObject[]): string {
  const count = (status: DiffStatus) => objects.filter((o) => o.status === status).length;
  const differences = objects.length - count("same");
  const same = count("same");
  const sameText = same ? ` ${same} the same.` : "";
  if (differences === 0) return objects.length === 0 ? "Both schemas are empty." : `No differences: ${same === 1 ? "1 object is" : `${same} objects are`} the same.`;
  const parts = (["added", "changed", "removed"] as const)
    .filter((s) => count(s) > 0)
    .map((s) => `${count(s)} to ${s === "added" ? "create" : s === "changed" ? "alter" : "drop"}`);
  return `${differences === 1 ? "1 difference" : `${differences} differences`}: ${parts.join(", ")}.${sameText}`;
}

/** The schema to compare with first: the target's name elsewhere, else any other schema. */
export function defaultSourceSchema(schemas: readonly string[], target: { schema: string; sameDatabase: boolean }): string | undefined {
  if (!target.sameDatabase && schemas.includes(target.schema)) return target.schema;
  return schemas.find((s) => !target.sameDatabase || s !== target.schema) ?? schemas[0];
}
