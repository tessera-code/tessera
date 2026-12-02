import { describe, expect, it } from "vitest";
import type { UpdateState, UpdateStatus } from "../../../shared/ipc";
import { sidebarUpdate, updateSummary } from "./update-model";

const status = (update: UpdateState): UpdateStatus => ({ current: "0.1.0", channel: "stable", update });

describe("update texts", () => {
  it("say what's happening", () => {
    const now = 10 * 60_000;
    expect(updateSummary(status({ state: "up-to-date", checkedAt: now - 3 * 60_000 }), now)).toBe("Tessera 0.1.0 is the latest version. Checked 3 minutes ago.");
    expect(updateSummary(status({ state: "up-to-date", checkedAt: now }), now)).toMatch(/just now/);
    expect(updateSummary(status({ state: "downloading", version: "0.2.0", percent: 40 }))).toBe("Downloading Tessera 0.2.0… 40%");
    expect(updateSummary(status({ state: "ready", version: "0.2.0" }))).toMatch(/^Tessera 0.2.0 is ready/);
    expect(updateSummary(status({ state: "unsupported", reason: "Updates are off in development builds." }))).toBe("Updates are off in development builds.");
  });

  it("only show in the sidebar when there's something to see or do", () => {
    expect(sidebarUpdate(status({ state: "up-to-date", checkedAt: 0 }))).toBeUndefined();
    expect(sidebarUpdate(status({ state: "error", message: "offline", checkedAt: 0 }))).toBeUndefined();
    expect(sidebarUpdate(status({ state: "downloading", version: "0.2.0", percent: 5 }))).toEqual({ text: "Downloading update 0.2.0", percent: 5, restart: false });
    expect(sidebarUpdate(status({ state: "ready", version: "0.2.0" }))).toEqual({ text: "Tessera 0.2.0 is ready", restart: true });
    expect(sidebarUpdate(undefined)).toBeUndefined();
  });
});
