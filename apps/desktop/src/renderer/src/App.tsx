import { useEffect, useState } from "react";
import type { AppInfo } from "../../shared/ipc";
import { api } from "./api";

/**
 * App shell: connection navigator on the left, workspace on the right.
 * Both are placeholders until the connection manager (phase 1) lands.
 */
export function App() {
  const [info, setInfo] = useState<AppInfo | null>(null);

  useEffect(() => {
    api.app.getInfo().then(setInfo).catch(console.error);
  }, []);

  return (
    <div className="flex h-full">
      <aside className="w-64 shrink-0 border-r border-border bg-panel p-4">
        <h1 className="text-lg font-semibold tracking-tight">Tessera</h1>
        <p className="mt-6 text-sm text-muted">No connections yet.</p>
      </aside>
      <main className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p className="text-xl">Connect to a database to get started.</p>
        <p className="text-sm text-muted">Postgres, MySQL, SQLite and MongoDB are coming first.</p>
        {info && (
          <p className="mt-8 font-mono text-xs text-muted">
            v{info.version} · Electron {info.electron} · {info.platform}
          </p>
        )}
      </main>
    </div>
  );
}
