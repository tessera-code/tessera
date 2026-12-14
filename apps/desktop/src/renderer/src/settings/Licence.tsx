import { useEffect, useState } from "react";
import type { LicenceStatus } from "../../../shared/ipc";
import { api } from "../api";
import { Button } from "../components/ui";
import { toIpcError } from "../connections/useConnections";

/** Settings → Licence: who the licence is for, or a box to paste a licence key into. */
export function LicenceSection() {
  const [status, setStatus] = useState<LicenceStatus>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  useEffect(() => {
    let live = true;
    api.licence.status().then(
      (s) => live && setStatus(s),
      (err) => live && setFailure(toIpcError(err).message),
    );
    return () => {
      live = false;
    };
  }, []);

  const run = async (work: () => Promise<LicenceStatus>) => {
    setBusy(true);
    setFailure(null);
    try {
      setStatus(await work());
      setText("");
      setConfirmRemove(false);
    } catch (err) {
      setFailure(toIpcError(err).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="settings-licence">
      <h3 id="settings-licence" className="text-sm font-semibold">
        Licence
      </h3>
      {status?.state === "valid" ? (
        <>
          <p className="mt-2 text-sm">
            Licensed to <strong>{status.name ? `${status.name} (${status.email})` : status.email}</strong>.
          </p>
          <p className="mt-1 text-xs text-muted">
            Issued {new Date(status.issuedAt).toLocaleDateString(undefined, { dateStyle: "long" })}. It never expires and covers every future version.
          </p>
          <div className="mt-3 flex items-center gap-2">
            {confirmRemove ? (
              <>
                <span className="text-xs">Remove the licence from this computer?</span>
                <Button className="px-2 py-0.5 text-xs" variant="danger" disabled={busy} onClick={() => void run(() => api.licence.remove())}>
                  Remove
                </Button>
                <Button className="px-2 py-0.5 text-xs" onClick={() => setConfirmRemove(false)}>
                  Keep
                </Button>
              </>
            ) : (
              <Button className="px-2 py-0.5 text-xs" onClick={() => setConfirmRemove(true)}>
                Remove licence…
              </Button>
            )}
          </div>
        </>
      ) : (
        <>
          <p className="mt-1 text-xs text-muted">
            Everything is free on databases on this computer. On remote databases, a licence adds creating tables and other objects, schema compare, ER diagrams,
            import and export, saved queries and AI assistance.
          </p>
          {status?.state === "invalid" && (
            <p role="alert" className="mt-2 text-xs text-danger">
              The saved licence isn&apos;t valid: {status.message}
            </p>
          )}
          <label className="mt-3 block text-sm font-medium" htmlFor="settings-licence-key">
            Licence key
          </label>
          <textarea
            id="settings-licence-key"
            rows={3}
            spellCheck={false}
            placeholder="TESSERA1.…"
            className="mt-1.5 w-full resize-none rounded-md border border-border bg-bg px-3 py-1.5 font-mono text-xs outline-none focus:border-accent"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <div className="mt-2 flex justify-end">
            <Button disabled={busy || text.trim() === ""} onClick={() => void run(() => api.licence.install(text))}>
              Activate
            </Button>
          </div>
        </>
      )}
      {failure && (
        <p role="alert" className="mt-2 text-xs text-danger">
          {failure}
        </p>
      )}
    </section>
  );
}
