import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { UpdateChannel, UpdateStatus } from "../shared/ipc";
import { parseChannel, UpdateService, type Updater } from "./updater";

class FakeUpdater extends EventEmitter implements Updater {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  allowPrerelease = false;
  allowDowngrade = true;
  checks = 0;
  installs: [boolean | undefined, boolean | undefined][] = [];
  /** What the next check does. */
  next: (u: FakeUpdater) => void = (u) => u.emit("update-not-available");
  async checkForUpdates() {
    this.checks++;
    this.emit("checking-for-update");
    this.next(this);
    return null;
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean) {
    this.installs.push([isSilent, isForceRunAfter]);
  }
}

function setup(channel: UpdateChannel = "stable", unsupported?: string) {
  const updater = new FakeUpdater();
  const seen: UpdateStatus[] = [];
  let saved = channel;
  const store = { get: () => saved, set: vi.fn(async (c: UpdateChannel) => void (saved = c)) };
  const service = new UpdateService({ updater, version: "0.1.0", channel: store, unsupported, notify: (s) => seen.push(s), platform: "win32", now: () => 1000 });
  return { updater, service, seen, store };
}

describe("UpdateService", () => {
  it("downloads a newer version in the background and installs it on restart", async () => {
    const { updater, service, seen } = setup();
    expect(updater).toMatchObject({ autoDownload: true, autoInstallOnAppQuit: true, allowPrerelease: false, allowDowngrade: false });
    updater.next = (u) => {
      u.emit("update-available", { version: "0.2.0" });
      u.emit("download-progress", { percent: 42.4 });
    };
    expect((await service.check()).update).toEqual({ state: "downloading", version: "0.2.0", percent: 42 });
    updater.emit("update-downloaded", { version: "0.2.0" });
    expect(seen.map((s) => s.update.state)).toEqual(["checking", "checking", "downloading", "downloading", "ready"]);

    // A ready update isn't checked again or lost to a later error.
    await service.check();
    updater.emit("error", new Error("offline"));
    expect(updater.checks).toBe(1);
    expect(service.status().update).toEqual({ state: "ready", version: "0.2.0" });
    service.install();
    expect(updater.installs).toEqual([[true, true]]);
  });

  it("reports up to date, and explains failures", async () => {
    const { updater, service } = setup();
    expect((await service.check()).update).toEqual({ state: "up-to-date", checkedAt: 1000 });
    updater.next = () => {
      throw new Error("getaddrinfo ENOTFOUND github.com");
    };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await service.check()).update).toEqual({
      state: "error",
      message: "Couldn't reach GitHub to check for updates. Check your internet connection.",
      checkedAt: 1000,
    });
    service.install(); // nothing to install
    expect(updater.installs).toEqual([]);
  });

  it("saves the channel, takes pre-releases on Beta, and checks again", async () => {
    const { updater, service, store } = setup("stable");
    const status = await service.setChannel("beta");
    expect(store.set).toHaveBeenCalledWith("beta");
    expect(updater.allowPrerelease).toBe(true);
    expect(updater.checks).toBe(1);
    expect(status).toMatchObject({ channel: "beta", current: "0.1.0" });
    await service.setChannel("stable");
    expect(updater.allowPrerelease).toBe(false);
    expect(updater.allowDowngrade).toBe(false);
  });

  it("does nothing where updates can't work, and explains unsigned macOS builds", async () => {
    const { updater, service } = setup("stable", "Updates are off in development builds.");
    expect((await service.check()).update).toEqual({ state: "unsupported", reason: "Updates are off in development builds." });
    expect(updater.checks).toBe(0);

    const mac = new FakeUpdater();
    const macService = new UpdateService({ updater: mac, version: "0.1.0", channel: { get: () => "stable", set: async () => undefined }, notify: () => undefined, platform: "darwin" });
    mac.next = (u) => u.emit("error", new Error("Could not get code signature for running application"));
    await macService.check();
    expect(macService.status().update).toMatchObject({ state: "error", message: expect.stringMatching(/signed app/) });
  });

  it("reads unknown channels as Stable", () => {
    expect([parseChannel("beta"), parseChannel("stable"), parseChannel("nightly"), parseChannel(undefined)]).toEqual(["beta", "stable", "stable", "stable"]);
  });
});
