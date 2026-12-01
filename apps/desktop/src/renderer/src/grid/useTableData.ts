import { useCallback, useEffect, useRef, useState } from "react";
import type { Filter, ObjectRef } from "@tessera/core";
import { api, ApiError } from "../api";
import { toIpcError } from "../connections/useConnections";
import { canLoadMore, initialPages, loadFailed, loadStarted, pageArrived, PAGE_SIZE, restart, type PagesState } from "./pages";
import type { Sort } from "./query-model";

/**
 * Loads a table's rows page by page with the given sort and filters, which
 * run on the server. Changing either starts over and cancels the request in
 * flight; so does unmounting (closing the tab).
 */
export function useTableData(connectionId: string, target: ObjectRef, sort: Sort, filters: Filter[]) {
  const [state, setState] = useState<PagesState>(initialPages);
  const stateRef = useRef(state);
  stateRef.current = state;
  const inFlight = useRef<string | null>(null);
  const queryKey = JSON.stringify([connectionId, target.path, target.kind, sort, filters]);

  const cancelInFlight = useCallback(() => {
    if (inFlight.current) void api.db.cancel(inFlight.current).catch(() => undefined);
    inFlight.current = null;
  }, []);

  const loadMore = useCallback(() => {
    const s = stateRef.current;
    if (!canLoadMore(s)) return;
    const generation = s.generation;
    const requestId = crypto.randomUUID();
    inFlight.current = requestId;
    const started = loadStarted(s);
    stateRef.current = started;
    setState(started);
    const [, path, kind, sortNow, filtersNow] = JSON.parse(queryKey) as [string, string[], ObjectRef["kind"], Sort, Filter[]];
    api.db
      .read(
        connectionId,
        { path, kind },
        {
          limit: PAGE_SIZE,
          ...(sortNow.length ? { sort: sortNow } : {}),
          ...(filtersNow.length ? { filters: filtersNow } : {}),
          ...(s.cursor ? { cursor: s.cursor } : {}),
        },
        requestId,
      )
      .then(
        (page) => setState((cur) => pageArrived(cur, generation, page)),
        (err: unknown) => {
          // A cancelled request belongs to a query that has been replaced.
          if (err instanceof ApiError && err.code === "cancelled") return;
          setState((cur) => loadFailed(cur, generation, toIpcError(err)));
        },
      )
      .finally(() => {
        if (inFlight.current === requestId) inFlight.current = null;
      });
  }, [connectionId, queryKey]);

  // A new query (or reload) starts from the first page.
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    cancelInFlight();
    const fresh = restart(stateRef.current);
    stateRef.current = fresh;
    setState(fresh);
    loadMore();
  }, [queryKey, reloads, loadMore, cancelInFlight]);

  useEffect(() => cancelInFlight, [cancelInFlight]);

  const retry = useCallback(() => {
    setState((s) => ({ ...s, error: undefined }));
    stateRef.current = { ...stateRef.current, error: undefined };
    loadMore();
  }, [loadMore]);

  return { ...state, loadMore, reload: useCallback(() => setReloads((n) => n + 1), []), retry };
}
