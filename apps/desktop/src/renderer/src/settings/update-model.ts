import type { UpdateStatus } from "../../../shared/ipc";

/** One line about updates for the Settings dialog. */
export function updateSummary(status: UpdateStatus, now = Date.now()): string {
  const u = status.update;
  switch (u.state) {
    case "unsupported":
      return u.reason;
    case "idle":
      return "Tessera checks for updates a few seconds after it starts, and every 6 hours.";
    case "checking":
      return "Checking for updates…";
    case "up-to-date":
      return `Tessera ${status.current} is the latest version. Checked ${ago(u.checkedAt, now)}.`;
    case "downloading":
      return `Downloading Tessera ${u.version}… ${u.percent}%`;
    case "ready":
      return `Tessera ${u.version} is ready. Restart to update; it also installs the next time you quit.`;
    case "error":
      return u.message;
  }
}

/** Whether the sidebar should show the update, and what it says. Quiet unless there's something to act on. */
export function sidebarUpdate(status: UpdateStatus | undefined): { text: string; percent?: number; restart: boolean } | undefined {
  const u = status?.update;
  if (u?.state === "downloading") return { text: `Downloading update ${u.version}`, percent: u.percent, restart: false };
  if (u?.state === "ready") return { text: `Tessera ${u.version} is ready`, restart: true };
  return undefined;
}

function ago(at: number, now: number): string {
  const minutes = Math.round((now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"} ago`;
}
