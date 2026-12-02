import type { UpdateChannel, UpdateState, UpdateStatus } from "../shared/ipc";

/** The part of electron-updater's AppUpdater this uses, so tests can pass a fake. */
export interface Updater {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: "checking-for-update" | "update-not-available", listener: () => void): unknown;
  on(event: "update-available" | "update-downloaded", listener: (info: { version: string }) => void): unknown;
  on(event: "download-progress", listener: (progress: { percent: number }) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

/** Where the update channel is kept: `preferences.updateChannel` in the settings file. */
export interface ChannelStore {
  get(): UpdateChannel;
  set(channel: UpdateChannel): Promise<void>;
}

export interface UpdateServiceOptions {
  updater: Updater;
  /** The running version. */
  version: string;
  channel: ChannelStore;
  /** Why updates can't work here (e.g. a development build); undefined when they can. */
  unsupported?: string | undefined;
  /** Called with every change, to tell the UI. */
  notify: (status: UpdateStatus) => void;
  platform?: NodeJS.Platform;
  now?: () => number;
}

/** How long after starting the first check waits, so it doesn't slow down startup. */
export const FIRST_CHECK_DELAY_MS = 10_000;
/** How often running copies check again. */
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Keeps an installed copy up to date from GitHub Releases: checks shortly
 * after starting and every few hours, downloads a newer version in the
 * background, and installs it on restart (or the next quit). electron-updater
 * checks the download's checksum, and its signature where the app is signed.
 *
 * Stable follows normal releases; Beta also takes GitHub pre-releases. Going
 * back from Beta to Stable doesn't downgrade: the next stable release updates
 * past the beta.
 */
export class UpdateService {
  private state: UpdateState;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private readonly now: () => number;

  constructor(private readonly options: UpdateServiceOptions) {
    this.now = options.now ?? Date.now;
    this.state = options.unsupported ? { state: "unsupported", reason: options.unsupported } : { state: "idle" };
    if (options.unsupported) return;

    const { updater } = options;
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    updater.allowDowngrade = false;
    updater.allowPrerelease = options.channel.get() === "beta";
    updater.on("checking-for-update", () => this.set({ state: "checking" }));
    updater.on("update-not-available", () => this.set({ state: "up-to-date", checkedAt: this.now() }));
    updater.on("update-available", (info) => this.set({ state: "downloading", version: info.version, percent: 0 }));
    updater.on("download-progress", (p) => {
      if (this.state.state === "downloading") this.set({ ...this.state, percent: Math.max(0, Math.min(100, Math.round(p.percent))) });
    });
    updater.on("update-downloaded", (info) => this.set({ state: "ready", version: info.version }));
    updater.on("error", (err) => {
      // Once downloaded, a later failed check doesn't take the ready update away.
      if (this.state.state === "ready") return;
      this.set({ state: "error", message: this.explain(err), checkedAt: this.now() });
    });
  }

  status(): UpdateStatus {
    return { current: this.options.version, channel: this.options.channel.get(), update: this.state };
  }

  /** Checks after a short delay, then every few hours. */
  start(): void {
    if (this.state.state === "unsupported") return;
    this.timers.push(setTimeout(() => void this.check(), FIRST_CHECK_DELAY_MS));
    this.timers.push(setInterval(() => void this.check(), CHECK_INTERVAL_MS));
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  /** Checks now, unless a check or download is under way or an update is ready. */
  async check(): Promise<UpdateStatus> {
    const busy = ["unsupported", "checking", "downloading", "ready"].includes(this.state.state);
    if (!busy) {
      this.set({ state: "checking" });
      try {
        await this.options.updater.checkForUpdates();
      } catch (err) {
        if (this.state.state === "checking") this.set({ state: "error", message: this.explain(err), checkedAt: this.now() });
      }
    }
    return this.status();
  }

  async setChannel(channel: UpdateChannel): Promise<UpdateStatus> {
    if (channel !== this.options.channel.get()) {
      await this.options.channel.set(channel);
      if (this.state.state !== "unsupported") {
        this.options.updater.allowPrerelease = channel === "beta";
        // A fresh check on the new channel; a ready update stays ready.
        if (this.state.state !== "ready" && this.state.state !== "downloading") this.state = { state: "idle" };
      }
      this.options.notify(this.status());
    }
    return this.check();
  }

  /** Restarts into the downloaded update. */
  install(): void {
    if (this.state.state !== "ready") return;
    // Silent: the user already chose to update, so the Windows installer mustn't ask again
    // (the assisted installer would show its pages). Then start the new version.
    this.options.updater.quitAndInstall(true, true);
  }

  private set(state: UpdateState): void {
    this.state = state;
    this.options.notify(this.status());
  }

  /** A message for the UI; the full error goes to the log. */
  private explain(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Update check failed:", err);
    if ((this.options.platform ?? process.platform) === "darwin" && /code signature|not signed|signature/i.test(message)) {
      return "Automatic updates on macOS need a signed app, which isn't set up yet. Download the new version from GitHub Releases.";
    }
    if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|net::ERR_|getaddrinfo|socket hang up/i.test(message)) {
      return "Couldn't reach GitHub to check for updates. Check your internet connection.";
    }
    if (/404|latest.*\.yml|Cannot find channel/i.test(message)) {
      return "No update information was found for this platform yet. Try again later.";
    }
    return `The update check failed: ${message}`;
  }
}

/** Reads the saved channel, defaulting to Stable. */
export function parseChannel(value: unknown): UpdateChannel {
  return value === "beta" ? "beta" : "stable";
}
