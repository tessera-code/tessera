import { useEffect, useState } from "react";
import type { UpdateChannel, UpdateStatus } from "../../../shared/ipc";
import { api, events } from "../api";
import { Button, Dialog, Spinner } from "../components/ui";
import { toIpcError } from "../connections/useConnections";
import { LicenceSection } from "./Licence";
import { sidebarUpdate, updateSummary } from "./update-model";

/** The update status, kept current by events from main. */
export function useUpdates(): UpdateStatus | undefined {
  const [status, setStatus] = useState<UpdateStatus>();
  useEffect(() => {
    let live = true;
    const stop = events.onUpdateStatus((s) => live && setStatus(s));
    api.updates.status().then(
      (s) => live && setStatus((current) => current ?? s),
      () => undefined,
    );
    return () => {
      live = false;
      stop();
    };
  }, []);
  return status;
}

const restart = () => void api.updates.install().catch(() => undefined);

/** At the bottom of the sidebar: download progress, then "Restart to update". Hidden otherwise. */
export function UpdateFooter({ status }: { status: UpdateStatus | undefined }) {
  const shown = sidebarUpdate(status);
  if (!shown) return null;
  return (
    <div role="status" className="border-t border-border px-4 py-3 text-xs">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate">{shown.text}</span>
        {shown.restart && (
          <Button variant="primary" className="px-2 py-0.5 text-xs" onClick={restart}>
            Restart
          </Button>
        )}
      </div>
      {shown.percent !== undefined && (
        <div className="mt-2 h-1 overflow-hidden rounded bg-white/10" aria-hidden>
          <div className="h-full bg-accent transition-[width]" style={{ width: `${shown.percent}%` }} />
        </div>
      )}
    </div>
  );
}

/** App settings: the licence, and updates (version, channel, check, restart). */
export function SettingsDialog({ status, onClose }: { status: UpdateStatus | undefined; onClose: () => void }) {
  const [failure, setFailure] = useState<string | null>(null);
  const u = status?.update;
  const unsupported = u?.state === "unsupported";
  const busy = u?.state === "checking" || u?.state === "downloading";

  const run = async (work: () => Promise<unknown>) => {
    setFailure(null);
    try {
      await work();
    } catch (err) {
      setFailure(toIpcError(err).message);
    }
  };

  return (
    <Dialog title="Settings" onClose={onClose}>
      <LicenceSection />

      <section aria-labelledby="settings-updates" className="mt-6 border-t border-border pt-5">
        <h3 id="settings-updates" className="text-sm font-semibold">
          Updates
        </h3>
        <p className="mt-1 text-xs text-muted">Version {status?.current ?? "…"}</p>

        <label className="mt-4 block text-sm font-medium" htmlFor="settings-channel">
          Channel
        </label>
        <select
          id="settings-channel"
          className="mt-1.5 w-full rounded-md border border-border bg-bg px-3 py-1.5 text-sm outline-none focus:border-accent"
          value={status?.channel ?? "stable"}
          disabled={!status}
          onChange={(e) => void run(() => api.updates.setChannel(e.target.value as UpdateChannel))}
        >
          <option value="stable">Stable</option>
          <option value="beta">Beta: pre-releases too</option>
        </select>
        <p className="mt-1 text-xs text-muted">
          Beta gets new versions earlier, before they&apos;re released to everyone. Switching back to Stable keeps your version until a newer stable one arrives.
        </p>

        <div role="status" className="mt-4 flex items-start gap-2 rounded-md border border-border bg-bg px-3 py-2 text-sm">
          {busy && <Spinner className="mt-1 text-muted" />}
          <span className={u?.state === "error" ? "text-danger" : ""}>{status ? updateSummary(status) : "…"}</span>
        </div>
        {u?.state === "downloading" && (
          <div className="mt-2 h-1 overflow-hidden rounded bg-white/10" aria-hidden>
            <div className="h-full bg-accent transition-[width]" style={{ width: `${u.percent}%` }} />
          </div>
        )}
        {failure && (
          <p role="alert" className="mt-2 text-xs text-danger">
            {failure}
          </p>
        )}
      </section>

      <div className="mt-5 flex justify-end gap-2">
        {u?.state === "ready" ? (
          <Button variant="primary" onClick={restart}>
            Restart to update
          </Button>
        ) : (
          <Button onClick={() => void run(() => api.updates.check())} disabled={unsupported || busy || !status}>
            Check for updates
          </Button>
        )}
        <Button variant={u?.state === "ready" ? "secondary" : "primary"} autoFocus onClick={onClose}>
          Close
        </Button>
      </div>
    </Dialog>
  );
}
